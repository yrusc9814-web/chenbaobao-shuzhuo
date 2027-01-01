package com.glint.tts

import android.content.Context
import android.os.SystemClock
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/** 删除音色结果。 */
data class VoiceDeleteResult(val deleted: Boolean)

/** 音色下载进度回调（线程不固定，调用方自行切线程）。 */
interface VoiceDownloadListener {
  fun onVoiceDownloadProgress(
    voiceId: String,
    status: String,
    downloadedBytes: Long,
    totalBytes: Long,
    progress: Double,
    source: String
  )
}

/**
 * 按需音色下载管理（linxi / luchuan；suqing 内置不可下载）。
 *
 * - 存储目录：`noBackupFilesDir/tts-voices/`，文件名 `<voiceId>.gguf` / `<voiceId>.gguf.part`。
 * - 双源顺序：主源 hf-mirror.com → 备源 huggingface.co；同一取消令牌覆盖双源。
 * - 每个源都会做字节数 + SHA-256 强校验；失败自动清理 `.part`，绝不留下损坏文件。
 * - 校验通过后同目录 `renameTo` 原子落盘，重复下载幂等。
 */
class GlintTtsVoiceManager private constructor(context: Context) {

  private val appContext: Context = context.applicationContext

  @Volatile
  private var progressListener: VoiceDownloadListener? = null

  private class DownloadTask(val voiceId: String) {
    val cancelled = AtomicBoolean(false)

    /** 是否已发出终态事件（done / cancelled / failed 严格互斥）：仅在 `synchronized(lockFor(voiceId))` 内读写。 */
    @Volatile
    var terminal: Boolean = false

    @Volatile
    var connection: HttpURLConnection? = null

    @Volatile
    var downloadedBytes: Long = 0L

    @Volatile
    var totalBytes: Long = 0L

    @Volatile
    var progress: Double = 0.0

    @Volatile
    var currentSource: String = ""
  }

  private class CancelledException : Exception()

  private class ValidationException(message: String) : Exception(message)

  private sealed class AttemptResult {
    class Success(val sha256: String) : AttemptResult()
    class Failure(val message: String) : AttemptResult()
    object Cancelled : AttemptResult()
  }

  private val activeDownloads = ConcurrentHashMap<String, DownloadTask>()
  private val lastErrors = ConcurrentHashMap<String, String>()
  /** 按 voiceId 分粒度的互斥锁表：串行化提交 / 取消 / 删除，杜绝磁盘文件竞争。 */
  private val voiceLocks = ConcurrentHashMap<String, Any>()

  private fun lockFor(voiceId: String): Any {
    return voiceLocks.computeIfAbsent(voiceId) { Any() }
  }

  private val voicesDir: File
    get() = File(appContext.noBackupFilesDir, "tts-voices")

  private fun finalFile(voiceId: String): File = File(voicesDir, "$voiceId.gguf")

  private fun partFile(voiceId: String): File = File(voicesDir, "$voiceId.gguf.part")

  /** 已下载音色的落盘路径（不含存在性判断）。 */
  fun voiceFileFor(voiceId: String): File = finalFile(voiceId)

  fun setDownloadListener(listener: VoiceDownloadListener?) {
    progressListener = listener
  }

  private fun ensureDir(): Boolean {
    val dir = voicesDir
    if (dir.exists()) return dir.isDirectory
    return dir.mkdirs() || dir.isDirectory
  }

  private fun isBundledAssetAvailable(spec: VoiceSpec): Boolean {
    val assetPath = spec.assetPath ?: return false
    return try {
      appContext.assets.open(assetPath).use { true }
    } catch (t: Throwable) {
      false
    }
  }

  private fun isInstalled(spec: VoiceSpec): Boolean {
    if (spec.isBundled) return isBundledAssetAvailable(spec)
    val file = finalFile(spec.voiceId)
    return file.exists() && file.length() == spec.sizeBytes
  }

  // ---------------------------------------------------------------------------
  // 状态查询
  // ---------------------------------------------------------------------------

  fun getVoiceStatuses(): List<Map<String, Any?>> {
    val result = ArrayList<Map<String, Any?>>(GlintTtsConstants.VOICE_SPECS.size)
    for (spec in GlintTtsConstants.VOICE_SPECS) {
      val task = activeDownloads[spec.voiceId]
      val downloading = task != null
      val installed = isInstalled(spec)
      val fileBytes: Long = when {
        spec.isBundled -> if (installed) spec.sizeBytes else 0L
        else -> {
          val file = finalFile(spec.voiceId)
          if (file.exists()) file.length() else 0L
        }
      }
      val error = if (downloading) null else lastErrors[spec.voiceId]
      val progress = when {
        task != null -> task.progress
        installed -> 1.0
        else -> 0.0
      }
      val status = when {
        downloading -> "downloading"
        error != null -> "error"
        installed -> "installed"
        else -> "not_installed"
      }
      result.add(
        mapOf(
          "voiceId" to spec.voiceId,
          "displayName" to spec.displayName,
          "isBundled" to spec.isBundled,
          "bundled" to spec.isBundled,
          "installed" to installed,
          "sizeBytes" to spec.sizeBytes,
          "fileBytes" to fileBytes,
          "downloading" to downloading,
          "progress" to progress,
          "error" to error,
          "status" to status
        )
      )
    }
    return result
  }

  // ---------------------------------------------------------------------------
  // 下载
  // ---------------------------------------------------------------------------

  /**
   * 同步执行一次音色下载（调用方应放在后台线程）。永不抛出，失败以结果 Map 返回。
   *
   * 成功：`{voiceId, installed:true, success:true, status:"installed", sizeBytes, fileBytes, sha256, error:null}`
   * 失败：`{voiceId, installed:false, success:false, status:"failed"|"cancelled"|"unavailable", error:String}`
   */
  fun downloadVoice(voiceId: String): Map<String, Any?> {
    val spec = GlintTtsConstants.findVoice(voiceId)
      ?: return failureMap(voiceId, "failed", "未知音色：$voiceId")

    if (spec.isBundled) {
      return if (isInstalled(spec)) {
        successMap(spec, spec.sizeBytes)
      } else {
        failureMap(voiceId, "unavailable", "内置音色资源缺失，无法下载")
      }
    }

    val task = DownloadTask(voiceId)
    // 与 deleteVoice / cancelTask 共用同一按 voiceId 临界区：安装检查与任务登记必须原子。
    var alreadyDownloading = false
    var alreadyInstalled = false
    synchronized(lockFor(voiceId)) {
      if (isInstalled(spec)) {
        alreadyInstalled = true
      } else if (activeDownloads.containsKey(voiceId)) {
        alreadyDownloading = true
      } else {
        activeDownloads[voiceId] = task
      }
    }
    if (alreadyInstalled) {
      val existing = finalFile(voiceId)
      lastErrors.remove(voiceId)
      return successMap(spec, if (existing.exists()) existing.length() else spec.sizeBytes)
    }
    if (alreadyDownloading) {
      return failureMap(voiceId, "failed", "该音色正在下载中，请稍候")
    }
    lastErrors.remove(voiceId)
    try {
      if (!ensureDir()) {
        val msg = "无法创建音色存储目录"
        if (claimTerminal(spec, task)) {
          lastErrors[voiceId] = msg
          emit(voiceId, "failed", 0L, spec.sizeBytes, 0.0, "")
        }
        return failureMap(voiceId, "failed", msg)
      }

      var lastMessage = "音色下载失败，请检查网络后重试"
      var lastSource = SOURCE_PRIMARY

      for ((index, url) in spec.urls.withIndex()) {
        if (task.cancelled.get()) break
        val source = if (index == 0) SOURCE_PRIMARY else SOURCE_FALLBACK
        lastSource = source
        task.currentSource = source
        task.downloadedBytes = 0L
        task.totalBytes = spec.sizeBytes
        task.progress = 0.0
        // 每次尝试开始前清理陈旧 .part
        safeDeletePartIfOwner(voiceId, task)
        when (val attempt = tryDownloadFromSource(spec, url, source, task)) {
          is AttemptResult.Success -> {
            lastErrors.remove(voiceId)
            return successMap(spec, spec.sizeBytes)
          }
          is AttemptResult.Cancelled -> {
            safeDeletePartIfOwner(voiceId, task)
            return failureMap(voiceId, "cancelled", "已取消下载")
          }
          is AttemptResult.Failure -> {
            lastMessage = attempt.message
            safeDeletePartIfOwner(voiceId, task)
          }
        }
      }

      if (task.cancelled.get()) {
        safeDeletePartIfOwner(voiceId, task)
        return failureMap(voiceId, "cancelled", "已取消下载")
      }
      safeDeletePartIfOwner(voiceId, task)
      if (claimTerminal(spec, task)) {
        lastErrors[voiceId] = lastMessage
        emit(voiceId, "failed", 0L, spec.sizeBytes, 0.0, lastSource)
      }
      return failureMap(voiceId, "failed", lastMessage)
    } catch (t: Throwable) {
      safeDeletePartIfOwner(voiceId, task)
      val msg = "音色下载失败，请重试"
      if (claimTerminal(spec, task)) {
        lastErrors[voiceId] = msg
        emit(voiceId, "failed", 0L, spec.sizeBytes, 0.0, task.currentSource)
      }
      return failureMap(voiceId, "failed", msg)
    } finally {
      synchronized(lockFor(voiceId)) {
        if (activeDownloads[voiceId] === task) {
          activeDownloads.remove(voiceId, task)
        }
      }
    }
  }

  /** 在按音色锁内抢占唯一终态：只有抢到（此前未终结）才允许发出终态事件。 */
  private fun claimTerminal(spec: VoiceSpec, task: DownloadTask): Boolean {
    synchronized(lockFor(spec.voiceId)) {
      if (task.terminal) return false
      task.terminal = true
      activeDownloads.remove(spec.voiceId, task)
      return true
    }
  }

  private fun tryDownloadFromSource(spec: VoiceSpec, url: String, source: String, task: DownloadTask): AttemptResult {
    val part = partFile(spec.voiceId)
    var connection: HttpURLConnection? = null
    try {
      if (task.cancelled.get()) return AttemptResult.Cancelled
      val conn = URL(url).openConnection() as? HttpURLConnection
        ?: return AttemptResult.Failure("下载地址无效")
      connection = conn
      task.connection = conn
      conn.connectTimeout = CONNECT_TIMEOUT_MS
      conn.readTimeout = READ_TIMEOUT_MS
      conn.instanceFollowRedirects = true
      conn.useCaches = false
      conn.requestMethod = "GET"
      conn.setRequestProperty("User-Agent", USER_AGENT)
      conn.setRequestProperty("Accept", "*/*")
      val code = conn.responseCode
      if (code != HttpURLConnection.HTTP_OK) {
        return AttemptResult.Failure("下载服务返回异常（HTTP $code）")
      }
      val contentLength = conn.contentLengthLong
      if (contentLength > 0L && contentLength != spec.sizeBytes) {
        return AttemptResult.Failure("音色文件大小与预期不符")
      }

      task.downloadedBytes = 0L
      task.totalBytes = spec.sizeBytes
      task.progress = 0.0
      emit(spec.voiceId, "downloading", 0L, spec.sizeBytes, 0.0, source)

      val digest = MessageDigest.getInstance("SHA-256")
      var written = 0L
      var lastEmitProgress = -1.0
      var lastEmitMs = 0L
      val buffer = ByteArray(16 * 1024)

      conn.inputStream.use { input ->
        FileOutputStream(part).use { out ->
          while (true) {
            if (task.cancelled.get()) throw CancelledException()
            val n = input.read(buffer)
            if (n < 0) break
            if (n == 0) continue
            out.write(buffer, 0, n)
            digest.update(buffer, 0, n)
            written += n
            if (written > spec.sizeBytes) {
              throw ValidationException("音色下载校验失败，请重试")
            }
            task.downloadedBytes = written
            val progress = (written.toDouble() / spec.sizeBytes.toDouble()).coerceIn(0.0, 1.0)
            task.progress = progress
            val now = SystemClock.elapsedRealtime()
            if (progress - lastEmitProgress >= 0.01 || now - lastEmitMs >= PROGRESS_THROTTLE_MS) {
              lastEmitProgress = progress
              lastEmitMs = now
              emit(spec.voiceId, "downloading", written, spec.sizeBytes, progress, source)
            }
          }
          out.flush()
          try {
            out.fd.sync()
          } catch (_: Throwable) {
          }
        }
      }

      if (task.cancelled.get()) throw CancelledException()
      if (written != spec.sizeBytes) {
        throw ValidationException("音色下载校验失败，请重试")
      }
      emit(spec.voiceId, "verifying", written, spec.sizeBytes, 1.0, source)

      val sha256 = digest.digest().joinToString("") { b -> "%02x".format(b.toInt() and 0xFF) }
      if (!sha256.equals(spec.sha256, ignoreCase = true)) {
        throw ValidationException("音色下载校验失败，请重试")
      }
      if (task.cancelled.get()) throw CancelledException()

      // 同目录原子发布：与取消 / 删除在同一把按 voiceId 的锁下串行，禁止非原子覆盖写目标文件。
      val target = finalFile(spec.voiceId)
      synchronized(lockFor(spec.voiceId)) {
        if (task.cancelled.get() || task.terminal) throw CancelledException()
        // 同目录 POSIX rename 原子替换旧目标，绝不先删除旧目标（避免异常窗口内目标丢失）。
        // 失败时保留原目标文件、清理临时分片并报错，绝不删除目标再二次挪动。
        val moved = part.renameTo(target)
        if (!moved || !target.exists() || target.length() != spec.sizeBytes) {
          safeDelete(part)
          throw ValidationException("保存音色文件失败，请重试")
        }
        // 提交成功即锁定唯一终态：此后任何取消 / 失败都不再发第二个终态事件。
        task.terminal = true
        activeDownloads.remove(spec.voiceId, task)
        lastErrors.remove(spec.voiceId)
      }
      // 发布成功后使校验指纹缓存失效：下次加载必须重新校验新文件。
      GlintTtsEngineManager.get(appContext).invalidateVoiceVerificationCache(spec.voiceId)

      task.progress = 1.0
      task.downloadedBytes = spec.sizeBytes
      emit(spec.voiceId, "done", spec.sizeBytes, spec.sizeBytes, 1.0, source)
      return AttemptResult.Success(sha256)
    } catch (t: Throwable) {
      if (t is CancelledException || task.cancelled.get()) {
        safeDeletePartIfOwner(spec.voiceId, task)
        return AttemptResult.Cancelled
      }
      val message = when (t) {
        is ValidationException -> t.message ?: "音色下载校验失败，请重试"
        is SocketTimeoutException -> "音色下载超时，请重试"
        is IOException -> "音色下载网络异常，请重试"
        else -> "音色下载失败，请重试"
      }
      safeDeletePartIfOwner(spec.voiceId, task)
      return AttemptResult.Failure(message)
    } finally {
      if (task.connection === connection) {
        task.connection = null
      }
      try {
        connection?.disconnect()
      } catch (_: Throwable) {
      }
    }
  }

  /** 取消进行中的下载：置取消标志 + 断开连接 + 立即删除 `.part` + 回调 cancelled。 */
  fun cancelVoiceDownload(voiceId: String): Boolean {
    val spec = GlintTtsConstants.findVoice(voiceId) ?: return false
    if (spec.isBundled) return false
    val task = activeDownloads[voiceId] ?: return false
    return cancelTask(spec, task)
  }

  private fun cancelTask(spec: VoiceSpec, task: DownloadTask): Boolean {
    var connectionToDisconnect: HttpURLConnection? = null
    synchronized(lockFor(spec.voiceId)) {
      // 已提交成功或已终结：绝不再发 cancelled 终态事件。
      if (activeDownloads[spec.voiceId] !== task || task.terminal) return false
      task.cancelled.set(true)
      task.terminal = true
      activeDownloads.remove(spec.voiceId, task)
      safeDelete(partFile(spec.voiceId))
      connectionToDisconnect = task.connection
    }
    // 断连与终态回调一律放到锁外，避免持锁回调或阻塞。
    try {
      connectionToDisconnect?.disconnect()
    } catch (_: Throwable) {
    }
    val total = if (spec.sizeBytes > 0L) spec.sizeBytes else 1L
    val progress = (task.downloadedBytes.toDouble() / total.toDouble()).coerceIn(0.0, 1.0)
    val source = task.currentSource.ifEmpty { SOURCE_PRIMARY }
    emit(spec.voiceId, "cancelled", task.downloadedBytes, spec.sizeBytes, progress, source)
    return true
  }

  /** 删除已下载的非内置音色；suqing 拒绝删除（deleted=false）。 */
  fun deleteVoice(voiceId: String): VoiceDeleteResult {
    val spec = GlintTtsConstants.findVoice(voiceId) ?: return VoiceDeleteResult(false)
    if (spec.isBundled) return VoiceDeleteResult(false)
    // 取消在跑任务放在锁外（cancelTask 自带按 voiceId 临界区，且在锁外断连与回调），避免持锁回调。
    val runningTask = synchronized(lockFor(voiceId)) { activeDownloads[voiceId] }
    if (runningTask != null) {
      cancelTask(spec, runningTask)
    }
    synchronized(lockFor(voiceId)) {
      val target = finalFile(voiceId)
      val part = partFile(voiceId)
      var ok = true
      try {
        if (target.exists() && !target.delete()) ok = false
      } catch (_: Throwable) {
        ok = false
      }
      try {
        if (part.exists() && !part.delete()) ok = false
      } catch (_: Throwable) {
        ok = false
      }
      if (ok) {
        lastErrors.remove(voiceId)
        ok = !target.exists() && !part.exists()
      }
      return VoiceDeleteResult(ok)
    }
  }

  // ---------------------------------------------------------------------------
  // 内部工具
  // ---------------------------------------------------------------------------

  private fun successMap(spec: VoiceSpec, fileBytes: Long): Map<String, Any?> {
    return mapOf(
      "voiceId" to spec.voiceId,
      "installed" to true,
      "success" to true,
      "status" to "installed",
      "sizeBytes" to spec.sizeBytes,
      "fileBytes" to fileBytes,
      "sha256" to spec.sha256,
      "error" to null
    )
  }

  private fun failureMap(voiceId: String, status: String, message: String): Map<String, Any?> {
    return mapOf(
      "voiceId" to voiceId,
      "installed" to false,
      "success" to false,
      "status" to status,
      "error" to message
    )
  }

  private fun emit(
    voiceId: String,
    status: String,
    downloadedBytes: Long,
    totalBytes: Long,
    progress: Double,
    source: String
  ) {
    val listener = progressListener ?: return
    try {
      listener.onVoiceDownloadProgress(voiceId, status, downloadedBytes, totalBytes, progress, source)
    } catch (_: Throwable) {
    }
  }

  /** 仅当当前无活跃下载任务或任务仍归本任务所有时才删除 `.part`，避免旧任务退出时误删新任务文件。 */
  private fun safeDeletePartIfOwner(voiceId: String, task: DownloadTask) {
    synchronized(lockFor(voiceId)) {
      val active = activeDownloads[voiceId]
      if (active === task || active == null) {
        safeDelete(partFile(voiceId))
      }
    }
  }

  private fun safeDelete(file: File) {
    try {
      if (file.exists()) file.delete()
    } catch (_: Throwable) {
    }
  }

  companion object {
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 30_000
    private const val PROGRESS_THROTTLE_MS = 120L
    private const val USER_AGENT = "GlintTTS/0.1 (Android; offline-voice-downloader)"
    const val SOURCE_PRIMARY = "hf-mirror.com"
    const val SOURCE_FALLBACK = "huggingface.co"

    @Volatile
    private var instance: GlintTtsVoiceManager? = null

    fun get(context: Context): GlintTtsVoiceManager {
      val existing = instance
      if (existing != null) return existing
      synchronized(this) {
        val again = instance
        if (again != null) return again
        val created = GlintTtsVoiceManager(context.applicationContext)
        instance = created
        return created
      }
    }
  }
}
