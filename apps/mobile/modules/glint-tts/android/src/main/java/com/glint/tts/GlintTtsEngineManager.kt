package com.glint.tts

import android.content.Context
import org.json.JSONArray
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest

/** 原生静态切句结果（UTF-16 偏移相对段落文本）。 */
data class SplitSentence(
  val text: String,
  val utf16Start: Int,
  val utf16End: Int
)

/**
 * 原生 TTS 引擎管理：进程级单例，串行化模型加载/切换/合成，避免重复加载 5MB 音色模型。
 *
 * 句柄生命周期：先建后拆（新句柄创建成功后才销毁旧句柄）；新句柄为 0 时立即失败、不泄露指针。
 */
class GlintTtsEngineManager private constructor(context: Context) {

  private val appContext: Context = context.applicationContext
  private val engineLock = Any()
  private val assetLock = Any()

  private var handle: Long = 0L

  @Volatile
  var activeVoiceId: String = GlintTtsConstants.DEFAULT_VOICE_ID
    private set

  @Volatile
  var lastError: String? = null
    private set

  private val bundledDir: File
    get() = File(appContext.noBackupFilesDir, "tts-bundled")

  private val yomiCacheFile: File
    get() = File(bundledDir, "mili-yomi-zh-q4_1.gguf")

  private val voicesDir: File
    get() = File(appContext.noBackupFilesDir, "tts-voices")

  // ---------------------------------------------------------------------------
  // 查询
  // ---------------------------------------------------------------------------

  fun hasEngine(): Boolean = synchronized(engineLock) { handle != 0L }

  /** 资产是否存在于 APK assets/ 中（打开即验证，不读取全部字节）。 */
  fun isBundledAssetAvailable(assetPath: String): Boolean {
    return try {
      appContext.assets.open(assetPath).use { true }
    } catch (t: Throwable) {
      false
    }
  }

  /** 音色是否已安装可用（内置看 APK 资产；下载音色看文件存在且字节数一致）。 */
  fun isVoiceInstalled(voiceId: String): Boolean {
    val spec = GlintTtsConstants.findVoice(voiceId) ?: return false
    if (spec.isBundled) {
      val assetPath = spec.assetPath ?: return false
      return isBundledAssetAvailable(assetPath)
    }
    val file = voiceFile(voiceId)
    return file.exists() && file.length() == spec.sizeBytes
  }

  fun voiceFile(voiceId: String): File = File(voicesDir, "$voiceId.gguf")

  // ---------------------------------------------------------------------------
  // 加载 / 切换音色
  // ---------------------------------------------------------------------------

  /** 惰性加载默认音色（suqing）。 */
  fun ensureEngine(): Boolean {
    synchronized(engineLock) {
      if (handle != 0L) return true
      return loadVoiceLocked(GlintTtsConstants.DEFAULT_VOICE_ID)
    }
  }

  /**
   * 切换/加载指定音色。已激活同一音色且句柄有效时直接返回 true。
   * 加载失败时保留旧句柄（先建后拆），返回 false 并更新 [lastError]。
   */
  fun setVoice(voiceId: String): Boolean {
    synchronized(engineLock) {
      if (handle != 0L && activeVoiceId == voiceId) return true
      return loadVoiceLocked(voiceId)
    }
  }

  private fun loadVoiceLocked(voiceId: String): Boolean {
    val spec = GlintTtsConstants.findVoice(voiceId)
    if (spec == null) {
      lastError = "未知音色：$voiceId"
      return false
    }
    if (!GlintTtsNativeBridge.isNativeAvailable) {
      lastError = "语音引擎不可用（原生库未加载）"
      return false
    }
    val newHandle: Long = try {
      if (spec.isBundled) {
        // 内置音色直接流式读取 APK 资产，不再冗余落盘到 noBackupFilesDir
        val assetPath = spec.assetPath ?: GlintTtsConstants.ASSET_SUQING_PATH
        val ttsBytes = readAssetBytes(assetPath, spec.sizeBytes, spec.sha256)
        if (ttsBytes == null) {
          lastError = "内置音色资源缺失或损坏：${spec.displayName}"
          return false
        }
        // 内置 suqing 使用的 yomi 同样直接读资产，不强制写盘
        val yomiBytes = readAssetBytes(
          GlintTtsConstants.ASSET_YOMI_PATH,
          GlintTtsConstants.YOMI_SIZE_BYTES,
          GlintTtsConstants.YOMI_SHA256
        )
        GlintTtsNativeBridge.nativeCreateFromBytes(ttsBytes, yomiBytes)
      } else {
        val voiceFile = voiceFile(voiceId)
        if (!voiceFile.exists() || voiceFile.length() != spec.sizeBytes) {
          lastError = "音色未下载或文件不完整：${spec.displayName}"
          return false
        }
        // 长度一致仍可能被篡改或静默损坏：加载前必须过 SHA-256（同一未改动文件走轻量缓存，不重复哈希）。
        if (!verifyDownloadedVoiceFile(voiceId, voiceFile, spec)) {
          lastError = "音色文件校验失败（已被篡改或损坏）：${spec.displayName}"
          return false
        }
        // 仅按需下载音色走路径加载：此时才把 yomi 校验后原子缓存到磁盘
        val yomiFile = ensureYomiCacheFile()
        GlintTtsNativeBridge.nativeCreateFromPaths(voiceFile.absolutePath, yomiFile?.absolutePath)
      }
    } catch (t: Throwable) {
      lastError = "音色加载异常：${t.message ?: t.javaClass.simpleName}"
      return false
    }
    if (newHandle == 0L) {
      // 新句柄无效：绝不写入 handle，也不销毁旧句柄（先建后拆，失败不丢当前引擎）
      // 注意：只把 0 视为失败，Android ARM64 MTE/TBI 合法负值 jlong 句柄不可误判。
      lastError = readNativeError() ?: "音色加载失败：${spec.displayName}"
      return false
    }
    val oldHandle = handle
    handle = newHandle
    activeVoiceId = voiceId
    lastError = null
    if (oldHandle != 0L && oldHandle != newHandle) {
      try {
        GlintTtsNativeBridge.nativeDestroy(oldHandle)
      } catch (_: Throwable) {
      }
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // 合成 / 切句
  // ---------------------------------------------------------------------------

  /**
   * 静态切句：直接走原生 `nativeSplitSentences`，绝不手写正则切句。
   * native 不可用 / 解析失败时返回空列表。
   */
  fun splitSentences(paragraph: String, maxChars: Int = 60): List<SplitSentence> {
    if (paragraph.isEmpty()) return emptyList()
    if (!GlintTtsNativeBridge.isNativeAvailable) return emptyList()
    val safeMax = if (maxChars <= 0) 60 else maxChars
    val raw = try {
      GlintTtsNativeBridge.nativeSplitSentences(paragraph, safeMax)
    } catch (t: Throwable) {
      return emptyList()
    }
    if (raw.isBlank()) return emptyList()
    return try {
      val array = JSONArray(raw)
      val result = ArrayList<SplitSentence>(array.length())
      var cursor = 0
      for (i in 0 until array.length()) {
        val obj = array.optJSONObject(i) ?: continue
        val text = obj.optString("text", "")
        if (text.isEmpty()) continue
        val start = if (obj.has("utf16Start")) obj.optInt("utf16Start", cursor) else cursor
        val end = if (obj.has("utf16End")) obj.optInt("utf16End", start + text.length) else start + text.length
        if (start < 0 || end <= start) continue
        result.add(SplitSentence(text = text, utf16Start = start, utf16End = end))
        cursor = end
      }
      result
    } catch (t: Throwable) {
      emptyList()
    }
  }

  /**
   * 合成单句。串行于 [engineLock]；失败（含未初始化 / 原生异常）返回 `status != 0` 的结果，绝不抛出。
   */
  fun synthesizeSentence(sentence: String, speed: Double, seed: Int): SynthPacketResult {
    val safeSpeed = if (speed.isFinite()) speed.toFloat().coerceIn(0.25f, 4.0f) else 1.0f
    if (!GlintTtsNativeBridge.isNativeAvailable) {
      return SynthPacketResult.failure(1, "语音引擎不可用")
    }
    return try {
      val packet: ByteArray = synchronized(engineLock) {
        if (handle == 0L) return SynthPacketResult.failure(1, "语音引擎未初始化")
        GlintTtsNativeBridge.nativeSynthesizeSentence(handle, sentence, null, safeSpeed, seed)
      }
      if (packet.isEmpty()) {
        return SynthPacketResult.failure(1, readNativeError() ?: "语音合成失败")
      }
      GlintTtsNativeBridge.parseSynthesisPacket(packet)
    } catch (t: Throwable) {
      SynthPacketResult.failure(1, readNativeError() ?: (t.message ?: "语音合成异常"))
    }
  }

  /** 需要原生采样率时使用；句柄无效或原生不可用时回落默认 24000。 */
  fun sampleRate(): Int {
    if (!GlintTtsNativeBridge.isNativeAvailable) return GlintTtsConstants.SAMPLE_RATE
    return try {
      val h = synchronized(engineLock) { handle }
      if (h == 0L) return GlintTtsConstants.SAMPLE_RATE
      val sr = synchronized(engineLock) {
        if (handle == 0L) 0 else GlintTtsNativeBridge.nativeSampleRate(handle)
      }
      if (sr > 0) sr else GlintTtsConstants.SAMPLE_RATE
    } catch (t: Throwable) {
      GlintTtsConstants.SAMPLE_RATE
    }
  }

  /** 若当前引擎正驻留 [voiceId]，安全释放句柄并把 activeVoiceId 归位默认音色（不加载模型）。 */
  fun releaseIfActiveVoice(voiceId: String): Boolean {
    synchronized(engineLock) {
      if (handle == 0L || activeVoiceId != voiceId) return false
      val old = handle
      handle = 0L
      activeVoiceId = GlintTtsConstants.DEFAULT_VOICE_ID
      if (old != 0L) {
        try {
          GlintTtsNativeBridge.nativeDestroy(old)
        } catch (_: Throwable) {
        }
      }
      return true
    }
  }

  /** 销毁当前句柄（仅在服务销毁/进程退出时调用）。 */
  fun release() {
    synchronized(engineLock) {
      val old = handle
      handle = 0L
      if (old != 0L) {
        try {
          GlintTtsNativeBridge.nativeDestroy(old)
        } catch (_: Throwable) {
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 资产 / 缓存
  // ---------------------------------------------------------------------------

  private fun readNativeError(): String? {
    return try {
      val err = GlintTtsNativeBridge.nativeLastError()
      if (err.isNullOrBlank()) null else err
    } catch (t: Throwable) {
      null
    }
  }

  /**
   * 直接从 APK assets 读取字节（不落盘）。
   * 资产缺失 / 字节数不符 / SHA-256 不符返回 null。
   */
  private fun readAssetBytes(assetPath: String, expectedSize: Long, expectedSha256: String?): ByteArray? {
    val bytes = try {
      appContext.assets.open(assetPath).use { input -> input.readBytes() }
    } catch (t: Throwable) {
      return null
    }
    if (bytes.size.toLong() != expectedSize) return null
    if (expectedSha256 != null && !sha256Hex(bytes).equals(expectedSha256, ignoreCase = true)) return null
    return bytes
  }

  private fun sha256Hex(bytes: ByteArray): String {
    return try {
      val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
      digest.joinToString("") { b -> "%02x".format(b.toInt() and 0xFF) }
    } catch (t: Throwable) {
      ""
    }
  }

  /** 已校验过的下载音色缓存条目：文件未改动（路径 / 修改时间 / 长度一致）时复用上次算出的 SHA-256。 */
  private data class VerifiedVoiceFile(
    val absolutePath: String,
    val lastModified: Long,
    val length: Long,
    val sha256: String
  )

  /** voiceId -> 最近一次通过校验的下载音色文件指纹（由 [assetLock] 保护）。 */
  private val verifiedVoiceFiles = HashMap<String, VerifiedVoiceFile>()

  private fun sha256HexOfFile(file: File): String? {
    return try {
      val md = MessageDigest.getInstance("SHA-256")
      file.inputStream().use { input ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
          val n = input.read(buffer)
          if (n < 0) break
          if (n > 0) md.update(buffer, 0, n)
        }
      }
      md.digest().joinToString("") { b -> "%02x".format(b.toInt() and 0xFF) }
    } catch (t: Throwable) {
      null
    }
  }

  /** 使指定音色的校验指纹缓存失效（删除 / 重新下载后必须重新校验，绝不信任旧指纹）。 */
  fun invalidateVoiceVerificationCache(voiceId: String) {
    synchronized(assetLock) {
      verifiedVoiceFiles.remove(voiceId)
    }
  }

  /** 下载音色加载前校验：长度 + SHA-256 都必须与规格一致；未改动文件复用缓存指纹。 */
  private fun verifyDownloadedVoiceFile(voiceId: String, file: File, spec: VoiceSpec): Boolean {
    synchronized(assetLock) {
      if (!file.exists() || file.length() != spec.sizeBytes) {
        verifiedVoiceFiles.remove(voiceId)
        return false
      }
      val path = file.absolutePath
      val lastModified = file.lastModified()
      val length = file.length()
      val cached = verifiedVoiceFiles[voiceId]
      if (cached != null && cached.absolutePath == path &&
        cached.lastModified == lastModified && cached.length == length &&
        cached.sha256.equals(spec.sha256, ignoreCase = true)
      ) {
        return true
      }
      val digest = sha256HexOfFile(file)
      if (digest == null || !digest.equals(spec.sha256, ignoreCase = true)) {
        verifiedVoiceFiles.remove(voiceId)
        return false
      }
      verifiedVoiceFiles[voiceId] = VerifiedVoiceFile(path, lastModified, length, digest)
      return true
    }
  }

  /**
   * 按需下载音色走 `nativeCreateFromPaths` 时需要 yomi 文件路径：
   * 复用缓存前校验字节数与 SHA-256（防磁盘静默损坏），不通过则重新从资产校验后原子落盘。
   */
  private fun ensureYomiCacheFile(): File? {
    synchronized(assetLock) {
      val cache = yomiCacheFile
      if (cache.exists() && cache.length() == GlintTtsConstants.YOMI_SIZE_BYTES) {
        if (verifyYomiCache(cache)) return cache
        try {
          cache.delete()
        } catch (_: Throwable) {
        }
      }
      val bytes = readAssetBytes(
        GlintTtsConstants.ASSET_YOMI_PATH,
        GlintTtsConstants.YOMI_SIZE_BYTES,
        GlintTtsConstants.YOMI_SHA256
      ) ?: return null
      return if (writeCacheAtomically(cache, bytes) &&
        cache.exists() &&
        cache.length() == GlintTtsConstants.YOMI_SIZE_BYTES &&
        verifyYomiCache(cache)
      ) {
        cache
      } else {
        null
      }
    }
  }

  private fun verifyYomiCache(file: File): Boolean {
    return try {
      if (file.length() != GlintTtsConstants.YOMI_SIZE_BYTES) return false
      val bytes = file.readBytes()
      bytes.size.toLong() == GlintTtsConstants.YOMI_SIZE_BYTES &&
        sha256Hex(bytes).equals(GlintTtsConstants.YOMI_SHA256, ignoreCase = true)
    } catch (t: Throwable) {
      false
    }
  }

  /**
   * 同目录 `.tmp` + `fsync` + `renameTo` 原子落盘。
   * 绝不先删目标文件、也不做非原子覆盖写兜底：失败时清理 `.tmp` 并保留既有目标文件，返回 false。
   */
  private fun writeCacheAtomically(target: File, bytes: ByteArray): Boolean {
    val dir = target.parentFile
    val tmp = File(dir, target.name + ".tmp")
    return try {
      if (dir != null && !dir.exists()) dir.mkdirs()
      try {
        if (tmp.exists()) tmp.delete()
      } catch (_: Throwable) {
      }
      FileOutputStream(tmp).use { out ->
        out.write(bytes)
        out.flush()
        try {
          out.fd.sync()
        } catch (_: Throwable) {
        }
      }
      val renamed = tmp.renameTo(target)
      if (!renamed) {
        try {
          if (tmp.exists()) tmp.delete()
        } catch (_: Throwable) {
        }
      }
      renamed && target.exists() && target.length() == bytes.size.toLong()
    } catch (_: Throwable) {
      try {
        if (tmp.exists()) tmp.delete()
      } catch (_: Throwable) {
      }
      false
    }
  }

  companion object {
    @Volatile
    private var instance: GlintTtsEngineManager? = null

    fun get(context: Context): GlintTtsEngineManager {
      val existing = instance
      if (existing != null) return existing
      synchronized(this) {
        val again = instance
        if (again != null) return again
        val created = GlintTtsEngineManager(context.applicationContext)
        instance = created
        return created
      }
    }
  }
}
