package com.glint.tts

import android.content.Context
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * 离线朗读 Expo Local Module（`GlintTts`）。
 *
 * 事件名与 TS 封装 `TTS_NATIVE_EVENTS` 对齐（onStateChanged / onProgress /
 * onChapterCompleted / onSleepTimerFinished / onError / onVoiceDownloadProgress）。
 */
class GlintTtsModule : Module() {

  private val mainHandler = Handler(Looper.getMainLooper())
  private val attachLock = Any()

  private var attachedContext: Context? = null
  private var attachedController: GlintTtsPlaybackController? = null
  private var attachedVoiceManager: GlintTtsVoiceManager? = null

  // 播放控制命令单线程串行执行，避免 start/pause/stop/seek 等并发乱序进入控制器。
  private val commandExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
    Thread(r, "glint-tts-cmd").apply { isDaemon = true }
  }

  private val downloadExecutor: ExecutorService = Executors.newCachedThreadPool { r ->
    Thread(r, "glint-tts-download").apply { isDaemon = true }
  }

  private val playbackListener = object : GlintTtsPlaybackController.PlaybackEventListener {
    override fun onStateChanged(body: Map<String, Any?>) {
      sendEventSafe("onStateChanged", body)
    }

    override fun onProgress(body: Map<String, Any?>) {
      sendEventSafe("onProgress", body)
    }

    override fun onChapterCompleted(body: Map<String, Any?>) {
      sendEventSafe("onChapterCompleted", body)
    }

    override fun onSleepTimerFinished(body: Map<String, Any?>) {
      sendEventSafe("onSleepTimerFinished", body)
    }

    override fun onError(body: Map<String, Any?>) {
      sendEventSafe("onError", body)
    }
  }

  private val voiceDownloadListener = object : VoiceDownloadListener {
    override fun onVoiceDownloadProgress(
      voiceId: String,
      status: String,
      downloadedBytes: Long,
      totalBytes: Long,
      progress: Double,
      source: String
    ) {
      val body = mapOf(
        "voiceId" to voiceId,
        "status" to status,
        "downloadedBytes" to downloadedBytes,
        "totalBytes" to totalBytes,
        "progress" to progress,
        "source" to source
      )
      sendEventSafe("onVoiceDownloadProgress", body)
    }
  }

  override fun definition() = ModuleDefinition {
    Name("GlintTts")

    Events(
      "onStateChanged",
      "onProgress",
      "onChapterCompleted",
      "onVoiceDownloadProgress",
      "onError",
      "onSleepTimerFinished"
    )

    OnCreate {
      ensureAttached()
    }

    OnDestroy {
      detach()
    }

    // ---- 引擎 / 音色 ----

    Function("isNativeAvailable") {
      GlintTtsNativeBridge.isNativeAvailable
    }

    Function("getVoiceStatuses") {
      val ctx = resolveContext() ?: return@Function emptyList<Map<String, Any?>>()
      ensureAttached()
      GlintTtsVoiceManager.get(ctx).getVoiceStatuses()
    }

    AsyncFunction("downloadVoice") { voiceId: String, promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(
          mapOf<String, Any?>(
            "voiceId" to voiceId,
            "installed" to false,
            "success" to false,
            "status" to "unavailable",
            "error" to "应用上下文不可用"
          )
        )
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(downloadExecutor, promise) {
        GlintTtsVoiceManager.get(ctx).downloadVoice(voiceId)
      }
    }

    Function("cancelVoiceDownload") { voiceId: String ->
      val ctx = resolveContext() ?: return@Function false
      ensureAttached()
      GlintTtsVoiceManager.get(ctx).cancelVoiceDownload(voiceId)
    }

    AsyncFunction("deleteVoice") { voiceId: String, promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(
          mapOf<String, Any?>(
            "voiceId" to voiceId,
            "deleted" to false,
            "fallbackVoiceId" to null
          )
        )
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        deleteVoiceInternal(ctx, voiceId)
      }
    }

    // ---- 播放控制 ----

    AsyncFunction("startPlayback") { payload: Map<String, Any?>, promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).start(payload)
      }
    }

    AsyncFunction("pause") { promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).pause()
      }
    }

    AsyncFunction("resume") { promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).resume()
      }
    }

    AsyncFunction("stop") { promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).stop()
      }
    }

    AsyncFunction("stopIfChapterEndGrace") { expectedSessionId: Double, expectedChapterIndex: Int, promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      if (!expectedSessionId.isFinite() || expectedSessionId <= 0.0) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).stopIfChapterEndGrace(
          expectedSessionId.toLong(),
          expectedChapterIndex
        )
      }
    }

    AsyncFunction("nextSentence") { promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).nextSentence()
      }
    }

    AsyncFunction("prevSentence") { promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).prevSentence()
      }
    }

    AsyncFunction("seekToParagraph") { paragraphIndex: Int, utf16Offset: Int, promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).seekToParagraph(paragraphIndex, utf16Offset)
      }
    }

    AsyncFunction("setVoice") { voiceId: String, promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).setVoice(voiceId)
      }
    }

    AsyncFunction("setSpeed") { speed: Double, expectedSessionId: Double?, promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      // 仅接受有限正数会话号：无效值视为未携带（null），由控制器按当前活跃会话处理。
      val expected = expectedSessionId?.takeIf { it.isFinite() && it > 0.0 }?.toLong()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).setSpeed(speed, expected)
      }
    }

    AsyncFunction("setSleepTimer") { mode: String, minutes: Int, expectedSessionId: Double?, promise: Promise ->
      val ctx = resolveContext()
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      ensureAttached()
      val expected = expectedSessionId?.takeIf { it.isFinite() && it > 0.0 }?.toLong()
      runAsync(commandExecutor, promise) {
        GlintTtsPlaybackController.get(ctx).setSleepTimer(mode, minutes, expected)
      }
    }

    // ---- 快照 / 统计 / 切句 ----

    Function("getPlaybackSnapshot") {
      val ctx = resolveContext()
      if (ctx == null) {
        // 上下文不可用时返回 null（不再返回空 Map，避免 TS 侧把 {} 当有效快照）。
        null
      } else {
        ensureAttached()
        GlintTtsPlaybackController.get(ctx).getPlaybackSnapshot()
      }
    }

    Function("drainListeningSeconds") {
      val ctx = resolveContext() ?: return@Function 0
      ensureAttached()
      GlintTtsPlaybackController.get(ctx).drainListeningSeconds()
    }

    Function("drainListeningSecondsByBook") {
      val ctx = resolveContext() ?: return@Function emptyMap<String, Int>()
      ensureAttached()
      GlintTtsPlaybackController.get(ctx).drainListeningSecondsByBook()
    }

    Function("restoreListeningSeconds") { bookId: String, seconds: Int ->
      val ctx = resolveContext() ?: return@Function false
      ensureAttached()
      GlintTtsPlaybackController.get(ctx).restoreListeningSeconds(bookId, seconds)
    }

    Function("splitSentences") { text: String, maxChars: Int ->
      val ctx = resolveContext() ?: return@Function emptyList<Map<String, Any>>()
      val safeMax = if (maxChars <= 0) 60 else maxChars
      val splits = GlintTtsEngineManager.get(ctx).splitSentences(text, safeMax)
      splits.mapIndexed { index, s ->
        mapOf<String, Any>(
          "index" to index,
          "text" to s.text,
          "utf16Start" to s.utf16Start,
          "utf16End" to s.utf16End
        )
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 内部实现
  // ---------------------------------------------------------------------------

  private fun resolveContext(): Context? {
    return try {
      appContext.reactContext?.applicationContext ?: appContext.currentActivity?.applicationContext
    } catch (_: Throwable) {
      null
    }
  }

  private fun ensureAttached() {
    val ctx = resolveContext() ?: return
    synchronized(attachLock) {
      val controller = GlintTtsPlaybackController.get(ctx)
      val voices = GlintTtsVoiceManager.get(ctx)
      controller.addEventListener(playbackListener)
      voices.setDownloadListener(voiceDownloadListener)
      attachedContext = ctx
      attachedController = controller
      attachedVoiceManager = voices
    }
  }

  private fun detach() {
    synchronized(attachLock) {
      attachedController?.removeEventListener(playbackListener)
      attachedVoiceManager?.setDownloadListener(null)
      attachedController = null
      attachedVoiceManager = null
      attachedContext = null
    }
  }

  private fun deleteVoiceInternal(ctx: Context, voiceId: String): Map<String, Any?> {
    val spec = GlintTtsConstants.findVoice(voiceId)
    if (spec == null || spec.isBundled) {
      return mapOf(
        "voiceId" to voiceId,
        "deleted" to false,
        "fallbackVoiceId" to null
      )
    }
    // 与播放控制命令串行：先由控制器解除播放侧对该音色的引用，再删除磁盘文件
    val controller = GlintTtsPlaybackController.get(ctx)
    val voiceManager = GlintTtsVoiceManager.get(ctx)
    val coordination = controller.handleVoiceDeleted(voiceId)
    if (coordination == GlintTtsPlaybackController.VoiceDeleteCoordination.FALLBACK_FAILED) {
      // 默认音色加载失败：禁止删除磁盘文件，绝不静默放行删除在用音色。
      return mapOf(
        "voiceId" to voiceId,
        "deleted" to false,
        "fallbackVoiceId" to null,
        "error" to "默认音色加载失败，已取消删除"
      )
    }
    val fallbackVoiceId: String? = if (
      coordination == GlintTtsPlaybackController.VoiceDeleteCoordination.FALLBACK_SUQING
    ) {
      GlintTtsConstants.DEFAULT_VOICE_ID
    } else {
      null
    }
    val deleted = voiceManager.deleteVoice(voiceId).deleted
    if (deleted) {
      // 删除成功后使该音色的校验指纹缓存失效，防止旧指纹残留误判新文件。
      GlintTtsEngineManager.get(ctx).invalidateVoiceVerificationCache(voiceId)
    }
    return mapOf(
      "voiceId" to voiceId,
      "deleted" to deleted,
      "fallbackVoiceId" to fallbackVoiceId
    )
  }

  private fun <T> runAsync(executor: ExecutorService, promise: Promise, block: () -> T) {
    try {
      executor.execute {
        val result: T = try {
          block()
        } catch (t: Throwable) {
          mainHandler.post {
            try {
              promise.reject("E_GLINT_TTS", t.message ?: "原生执行失败", t)
            } catch (_: Throwable) {
            }
          }
          return@execute
        }
        mainHandler.post {
          try {
            promise.resolve(result as Any?)
          } catch (_: Throwable) {
          }
        }
      }
    } catch (t: Throwable) {
      try {
        promise.reject("E_GLINT_TTS", t.message ?: "原生执行失败", t)
      } catch (_: Throwable) {
      }
    }
  }

  private fun sendEventSafe(name: String, body: Map<String, Any?>) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      emitNow(name, body)
    } else {
      mainHandler.post { emitNow(name, body) }
    }
  }

  private fun emitNow(name: String, body: Map<String, Any?>) {
    try {
      sendEvent(name, body)
    } catch (_: Throwable) {
    }
  }
}
