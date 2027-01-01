package com.glint.tts

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future

/**
 * 离线朗读播放控制器（进程级单例）。
 *
 * 线程模型：
 * - 公开控制方法任意线程可调用，核心状态由 [lock] 保护；
 * - [synthExecutor]（`glint-tts-synth` 单线程）按需预合成下一句，结果放入单槽 [prefetched]；
 * - [audioExecutor]（`glint-tts-audio` 单线程）负责 AudioTrack 阻塞写入与句尾等待；
 * - 主线程 60ms ticker 读取 playbackHeadPosition 驱动进度/逐词高亮、收听秒数、定时关闭淡出与快照持久化。
 */
class GlintTtsPlaybackController private constructor(context: Context) {

  interface PlaybackEventListener {
    fun onStateChanged(body: Map<String, Any?>)
    fun onProgress(body: Map<String, Any?>)
    fun onChapterCompleted(body: Map<String, Any?>)
    fun onSleepTimerFinished(body: Map<String, Any?>)
    fun onError(body: Map<String, Any?>)
  }

  private enum class PlaybackState(val wire: String) {
    IDLE("idle"),
    LOADING("loading"),
    PLAYING("playing"),
    PAUSED("paused"),
    STOPPED("stopped"),
    ERROR("error")
  }

  private enum class SentenceOutcome { PLAYED, ABORTED, FAILED, STALE_TOKEN }

  /**
   * 暂停原因状态机：只有 TRANSIENT_FOCUS 建立的暂停才允许音频焦点回归时自动恢复，
   * 用户主动暂停 / 永久失焦 / 耳机拔出 / 定时到期一律撤销自动恢复资格。
   */
  private enum class PauseReason { NONE, USER, TRANSIENT_FOCUS, PERMANENT_FOCUS, NOISY, SLEEP_TIMER }

  /** 删除在用音色的播放侧协调结果：三态明确区分，禁止静默放行删除。 */
  enum class VoiceDeleteCoordination { NOT_USING, FALLBACK_SUQING, FALLBACK_FAILED }

  private data class ParagraphPayload(val paragraphIndex: Int, val text: String)

  private data class ParsedPayload(
    val bookId: String,
    val bookTitle: String,
    val chapterIndex: Int,
    val chapterSlotRaw: Any?,
    val chapterSlotText: String,
    val chapterTitle: String,
    val paragraphs: List<ParagraphPayload>,
    val startParagraphIndex: Int,
    val startUtf16Offset: Int,
    val voiceId: String,
    val speed: Double,
    val sleepTimerMode: String,
    val sleepTimerMinutes: Int,
    val isChapterContinuation: Boolean = false,
    val expectedPlaybackSessionId: Long? = null,
    val expectedSourceChapterIndex: Int? = null
  )

  private data class QueueSentence(
    val paragraphIndex: Int,
    val sentenceIndex: Int,
    val text: String,
    val utf16Start: Int,
    val utf16End: Int
  )

  private data class StepInfo(val idx: Int, val sentence: QueueSentence)

  private class PrefetchedSynth(
    val synthToken: Int,
    val queueIndex: Int,
    val result: SynthPacketResult
  )

  private class PrefetchJob(
    val synthToken: Int,
    val queueIndex: Int,
    val future: Future<SynthPacketResult>
  )

  private class PrefetchPlan(
    val sentence: QueueSentence,
    val speed: Double,
    val token: Int
  )

  /** 取到的合成结果及其合成令牌（用于提交 AudioTrack 前复核令牌是否仍然有效）。 */
  private class ObtainedPacket(
    val packet: SynthPacketResult,
    val synthToken: Int
  )

  private val appContext: Context = context.applicationContext
  private val lock = Object()
  private val mainHandler = Handler(Looper.getMainLooper())
  private val engineManager = GlintTtsEngineManager.get(appContext)
  private val audioManager = appContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val prefs: SharedPreferences = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
  private val listeners = CopyOnWriteArrayList<PlaybackEventListener>()

  private val synthExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
    Thread(r, "glint-tts-synth").apply { isDaemon = true }
  }

  private val audioExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
    Thread(r, "glint-tts-audio").apply { isDaemon = true }
  }

  // ---- 会话状态（均由 lock 保护）----
  private var state: PlaybackState = PlaybackState.IDLE
  private var payload: ParsedPayload? = null
  private var queue: List<QueueSentence> = emptyList()
  private var currentIndex: Int = -1

  /** 原生会话代际：每次 start() 成功建立新会话时递增，用于 JS 丢弃过期事件。 */
  private var playbackSessionId: Long = 0L

  /** 播放代际：start / stop / seek / next / prev / setVoice 时递增，用于作废旧音频循环与预合成。 */
  private var generation: Int = 0

  /** 合成代际：所有上述操作 + setSpeed 时递增，用于作废预合成任务（不影响当前句播放）。 */
  private var synthToken: Int = 0

  private var activeLoopGeneration: Int = -1
  private var prefetched: PrefetchedSynth? = null
  private var prefetchJob: PrefetchJob? = null

  private var currentSentence: QueueSentence? = null
  private var currentPacket: SynthPacketResult? = null
  private var currentTimings: List<TtsTiming> = emptyList()
  private var currentTrack: AudioTrack? = null
  private var currentSampleRate: Int = GlintTtsConstants.SAMPLE_RATE
  private var currentSentenceFrames: Int = 0
  private var currentDurationMs: Int = 0
  private var currentPlayedMs: Long = 0L
  private var completedDurationMs: Long = 0L

  private var sleepTimerMode: String = "off"
  private var sleepDeadlineMs: Long = 0L
  private var appliedGain: Float = 1f
  private var pauseReason: PauseReason = PauseReason.NONE

  /** 瞬态失焦暂停建立时的自动恢复资格（会话号 + 代际）：非瞬态暂停一律撤销。 */
  private var transientResumeSessionId: Long = -1L
  private var transientResumeGeneration: Int = -1
  private var lastErrorMessage: String? = null

  /** 按书归属的待排空收听毫秒（仅真实播放帧推进时累计，绝不跨书串账）。 */
  private val pendingListeningMsByBook = HashMap<String, Long>()

  /** 按书归属的不足 1 毫秒余数分子（deltaFrames * 1000L 对 sampleRate 取余），避免高频短帧持续少记。 */
  private val pendingListeningRemainderNumByBook = HashMap<String, Long>()
  private var lastListeningTrack: AudioTrack? = null
  private var lastListeningHeadFrames: Long = 0L
  private var lastListeningTickMs: Long = 0L
  private var lastPersistElapsedMs: Long = 0L

  /** 分钟定时在章尾宽限期到期被清为 off 后置位：下一章续播绝不重启完整倒计时。 */
  private var continuationSleepBlocked: Boolean = false

  /** 本章节尾事件已成功认领续播的会话号：同一会话全链路最多只能被认领一次（防双监听并发接管）。 */
  private var continuationClaimedSessionId: Long = -1L

  /** 因定时到期（分钟定时 / end_of_chapter）终止的会话号：该会话后续任何续播请求一律拒绝（堵死 off 快照绕过）。 */
  private var sleepBlockedSessionId: Long = -1L

  /** 正在等待前台服务启动确认的恢复代际（-1 表示无）：用于识别并忽略过期失败回调。 */
  private var pendingResumeGeneration: Int = -1

  private var noisyReceiverRegistered: Boolean = false
  private val noisyReceiverLock = Any()

  /**
   * 章节自然结束后的宽限收尾定时器（与 generation 绑定，由 lock 保护）。
   * 5 秒内 JS 未启动下一章则由 [expireChapterEndGrace] 收尾；start / stop / setVoice 会取消。
   */
  private var chapterEndGraceRunnable: Runnable? = null

  // 以下两个字段只在主线程读写
  private var tickerRunning: Boolean = false

  private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
    when (focusChange) {
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        // 仅 PLAYING 时建立瞬态自动恢复资格；用户此前已手动暂停时不会被改写原因或授予恢复资格。
        pauseInternal(PauseReason.TRANSIENT_FOCUS)
      }
      AudioManager.AUDIOFOCUS_GAIN -> {
        var targetSession = -1L
        var targetGen = -1
        var shouldResume = false
        synchronized(lock) {
          if (state == PlaybackState.PAUSED &&
            pauseReason == PauseReason.TRANSIENT_FOCUS &&
            transientResumeSessionId == playbackSessionId &&
            transientResumeGeneration == generation &&
            payload != null
          ) {
            targetSession = playbackSessionId
            targetGen = generation
            // 原子清零恢复资格：同一暂停最多被焦点回归自动恢复一次。
            transientResumeSessionId = -1L
            transientResumeGeneration = -1
            shouldResume = true
          }
        }
        if (shouldResume) {
          resumeInternal(
            expectedSessionId = targetSession,
            expectedGeneration = targetGen,
            fromTransientFocus = true
          )
        }
      }
      AudioManager.AUDIOFOCUS_LOSS -> {
        pauseInternal(PauseReason.PERMANENT_FOCUS)
      }
    }
  }

  private val focusRequest: AudioFocusRequest by lazy {
    AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
      )
      .setWillPauseWhenDucked(true)
      .setOnAudioFocusChangeListener(focusChangeListener)
      .build()
  }

  private val noisyReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
        pauseInternal(PauseReason.NOISY)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 监听器
  // ---------------------------------------------------------------------------

  fun addEventListener(listener: PlaybackEventListener) {
    if (!listeners.contains(listener)) listeners.add(listener)
  }

  fun removeEventListener(listener: PlaybackEventListener) {
    listeners.remove(listener)
  }

  /** 取消章节宽限收尾定时器（调用方必须持有 [lock]）。 */
  private fun clearChapterEndGraceLocked() {
    val runnable = chapterEndGraceRunnable ?: return
    chapterEndGraceRunnable = null
    mainHandler.removeCallbacks(runnable)
  }

  private fun dispatch(block: (PlaybackEventListener) -> Unit) {
    for (l in listeners) {
      try {
        block(l)
      } catch (_: Throwable) {
      }
    }
  }

  private fun emitStateChanged() {
    val body = synchronized(lock) { buildStateBodyLocked() }
    emitStateChangedBody(body)
  }

  private fun emitStateChangedBody(body: Map<String, Any?>) {
    dispatch { it.onStateChanged(body) }
  }

  private fun emitProgress(body: Map<String, Any?>) {
    dispatch { it.onProgress(body) }
  }

  private fun emitChapterCompleted(body: Map<String, Any?>) {
    dispatch { it.onChapterCompleted(body) }
  }

  private fun emitSleepTimerFinished(body: Map<String, Any?>) {
    dispatch { it.onSleepTimerFinished(body) }
  }

  private fun emitErrorBody(body: Map<String, Any?>) {
    dispatch { it.onError(body) }
  }

  private fun emitError(code: String, message: String, bookId: String?, voiceId: String?) {
    val sessionId = synchronized(lock) { playbackSessionId }
    emitErrorBody(
      mapOf(
        "code" to code,
        "message" to message,
        "bookId" to bookId,
        "voiceId" to voiceId,
        "playbackSessionId" to sessionId
      )
    )
  }

  // ---------------------------------------------------------------------------
  // 公开控制方法
  // ---------------------------------------------------------------------------

  /**
   * 启动新章节播放。
   *
   * 两阶段失败语义：
   * - 准备阶段（参数 / 音色 / 空章 / 切句）失败：返回 false 并回报错误，保留原播放状态不打断既有会话；
   * - 已提交新会话后发生前台服务 / 音频焦点系统失败：中止本次尝试、清理资源、回报错误并回到 STOPPED。
   */
  fun start(raw: Map<String, Any?>): Boolean {
    val parsed = parsePayload(raw)
    if (parsed == null) {
      emitError("INVALID_PAYLOAD", "播放参数无效", null, null)
      return false
    }
    // 跨章续播阶段 1：认领前验证与原子认领（在 buildQueue / engineManager.setVoice 之前，防止并发重复接管）。
    var continuationClaimed = false
    var claimSourceGen = -1
    var claimSourceSessionId = -1L
    if (parsed.isChapterContinuation) {
      var rejected = false
      var stoppedExpired = false
      var expiredStateBody: Map<String, Any?>? = null
      var expiredSleepBody: Map<String, Any?>? = null
      synchronized(lock) {
        val expectedSession = parsed.expectedPlaybackSessionId
        val expectedChapter = parsed.expectedSourceChapterIndex
        val sourcePayload = payload
        val currentSession = playbackSessionId
        val claimNow = SystemClock.elapsedRealtime()
        if (expectedSession == null || expectedChapter == null ||
          expectedSession != currentSession ||
          sourcePayload == null || sourcePayload.bookId != parsed.bookId ||
          sourcePayload.chapterIndex != expectedChapter ||
          state != PlaybackState.LOADING || chapterEndGraceRunnable == null ||
          continuationSleepBlocked || sleepBlockedSessionId == currentSession ||
          continuationClaimedSessionId == currentSession
        ) {
          rejected = true
        } else if (sleepDeadlineMs > 0L && sleepDeadlineMs <= claimNow && isMinuteSleepTimerMode(sleepTimerMode)) {
          // 认领瞬间实时时钟复核：分钟定时刚好到期，取消宽限并阻断本会话任何续播（彻底堵死 off 快照绕过）。
          val expiredMode = sleepTimerMode
          clearChapterEndGraceLocked()
          sleepTimerMode = "off"
          sleepDeadlineMs = 0L
          appliedGain = 1f
          try {
            currentTrack?.setVolume(1f)
          } catch (_: Throwable) {
          }
          continuationSleepBlocked = true
          sleepBlockedSessionId = currentSession
          generation += 1
          pendingResumeGeneration = -1
          synthToken += 1
          state = PlaybackState.STOPPED
          lastListeningTickMs = claimNow
          expiredStateBody = buildStateBodyLocked()
          expiredSleepBody = mapOf(
            "mode" to expiredMode,
            "bookId" to sourcePayload.bookId,
            "chapterIndex" to sourcePayload.chapterIndex,
            "chapterSlot" to sourcePayload.chapterSlotRaw,
            "playbackSessionId" to currentSession
          )
          stoppedExpired = true
        } else {
          continuationClaimedSessionId = currentSession
          continuationClaimed = true
          claimSourceGen = generation
          claimSourceSessionId = currentSession
        }
      }
      if (stoppedExpired) {
        dropAudioFocus()
        unregisterNoisyReceiver()
        expiredStateBody?.let { emitStateChangedBody(it) }
        expiredSleepBody?.let { emitSleepTimerFinished(it) }
        return false
      }
      if (rejected) return false
    }
    if (!GlintTtsNativeBridge.isNativeAvailable) {
      emitError("NATIVE_UNAVAILABLE", "离线语音引擎不可用", parsed.bookId, parsed.voiceId)
      releaseContinuationClaim(continuationClaimed, claimSourceGen, claimSourceSessionId)
      return false
    }
    val spec = GlintTtsConstants.findVoice(parsed.voiceId)
    if (spec == null) {
      emitError("VOICE_UNKNOWN", "未知音色：${parsed.voiceId}", parsed.bookId, parsed.voiceId)
      releaseContinuationClaim(continuationClaimed, claimSourceGen, claimSourceSessionId)
      return false
    }
    if (!engineManager.isVoiceInstalled(parsed.voiceId)) {
      val msg = if (spec.isBundled) {
        "内置音色资源缺失（${spec.displayName}）"
      } else {
        "音色未下载：${spec.displayName}，请先下载该音色"
      }
      emitError("VOICE_NOT_INSTALLED", msg, parsed.bookId, parsed.voiceId)
      releaseContinuationClaim(continuationClaimed, claimSourceGen, claimSourceSessionId)
      return false
    }
    // 先切句校验章节是否为空，再加载音色：空章失败不再提前污染引擎已加载音色。
    val newQueue = buildQueue(parsed)
    if (newQueue.isEmpty()) {
      emitError("EMPTY_CHAPTER", "章节内容为空", parsed.bookId, parsed.voiceId)
      releaseContinuationClaim(continuationClaimed, claimSourceGen, claimSourceSessionId)
      return false
    }
    if (!engineManager.setVoice(parsed.voiceId)) {
      emitError(
        "VOICE_LOAD_FAILED",
        engineManager.lastError ?: "音色加载失败：${spec.displayName}",
        parsed.bookId,
        parsed.voiceId
      )
      releaseContinuationClaim(continuationClaimed, claimSourceGen, claimSourceSessionId)
      return false
    }
    val startIdx = resolveStartIndex(newQueue, parsed.startParagraphIndex, parsed.startUtf16Offset)

    var oldTrack: AudioTrack? = null
    var gen = 0
    var commitRejected = false
    var commitExpired = false
    var commitExpiredStateBody: Map<String, Any?>? = null
    var commitExpiredSleepBody: Map<String, Any?>? = null
    var persistPara = newQueue[startIdx].paragraphIndex
    var persistOff = newQueue[startIdx].utf16Start
    synchronized(lock) {
      val commitNow = SystemClock.elapsedRealtime()
      if (parsed.isChapterContinuation) {
        val stillValid = continuationClaimed && generation == claimSourceGen &&
          playbackSessionId == claimSourceSessionId &&
          state == PlaybackState.LOADING && chapterEndGraceRunnable != null &&
          !continuationSleepBlocked && sleepBlockedSessionId != playbackSessionId
        if (!stillValid) {
          // 模型准备 / 切句期间用户已 stop() 或切去别的书：绝不覆盖新会话。
          commitRejected = true
        } else if (sleepDeadlineMs > 0L && sleepDeadlineMs <= commitNow && isMinuteSleepTimerMode(sleepTimerMode)) {
          // 提交前实时时钟复核：定时在模型准备期间刚好到期，直接收尾为该会话的定时阻断终态。
          val expiredMode = sleepTimerMode
          val sourcePayload = payload
          clearChapterEndGraceLocked()
          sleepTimerMode = "off"
          sleepDeadlineMs = 0L
          appliedGain = 1f
          try {
            currentTrack?.setVolume(1f)
          } catch (_: Throwable) {
          }
          continuationSleepBlocked = true
          sleepBlockedSessionId = playbackSessionId
          generation += 1
          pendingResumeGeneration = -1
          synthToken += 1
          state = PlaybackState.STOPPED
          lastListeningTickMs = commitNow
          commitExpiredStateBody = buildStateBodyLocked()
          commitExpiredSleepBody = mapOf(
            "mode" to expiredMode,
            "bookId" to (sourcePayload?.bookId ?: parsed.bookId),
            "chapterIndex" to (sourcePayload?.chapterIndex ?: parsed.expectedSourceChapterIndex ?: parsed.chapterIndex),
            "chapterSlot" to (sourcePayload?.chapterSlotRaw ?: parsed.chapterSlotRaw),
            "playbackSessionId" to playbackSessionId
          )
          commitExpired = true
        }
      }
      if (!commitRejected && !commitExpired) {
        oldTrack = currentTrack
        settleListeningFramesLocked(payload, resetTracking = true)
        currentTrack = null
        currentSentence = null
        currentPacket = null
        currentTimings = emptyList()
        currentSentenceFrames = 0
        currentPlayedMs = 0L
        currentDurationMs = 0
        prefetched = null
        prefetchJob = null
        generation += 1
        clearChapterEndGraceLocked()
        synthToken += 1
        gen = generation
        playbackSessionId += 1
        payload = parsed
        queue = newQueue
        currentIndex = startIdx
        completedDurationMs = 0L
        pauseReason = PauseReason.NONE
        transientResumeSessionId = -1L
        transientResumeGeneration = -1
        lastErrorMessage = null
        state = PlaybackState.LOADING
        applySleepTimerFromPayloadLocked(parsed, commitNow)
        continuationSleepBlocked = false
        pendingResumeGeneration = -1
        appliedGain = 1f
        lastListeningTickMs = commitNow
        lastPersistElapsedMs = commitNow
        persistPara = newQueue[startIdx].paragraphIndex
        persistOff = newQueue[startIdx].utf16Start
      }
    }
    if (commitExpired) {
      dropAudioFocus()
      unregisterNoisyReceiver()
      commitExpiredStateBody?.let { emitStateChangedBody(it) }
      commitExpiredSleepBody?.let { emitSleepTimerFinished(it) }
      return false
    }
    if (commitRejected) return false
    releaseTrackQuietly(oldTrack)
    emitStateChanged() // loading

    // 先确保前台服务能起来（后台受限失败则不假播）；再申请音频焦点，失败则中止启动并清理本次状态。
    if (!startPlaybackService(gen)) {
      val abortedState = abortStartFailure(gen)
      dropAudioFocus()
      unregisterNoisyReceiver()
      emitError("FGS_START_FAILED", "未能启动后台播放服务，请稍后再试", parsed.bookId, parsed.voiceId)
      abortedState?.let { emitStateChangedBody(it) }
      return false
    }
    if (!requestAudioFocus()) {
      val abortedState = abortStartFailure(gen)
      dropAudioFocus()
      unregisterNoisyReceiver()
      emitError("AUDIO_FOCUS_DENIED", "未能获取音频焦点，请稍后再试", parsed.bookId, parsed.voiceId)
      abortedState?.let { emitStateChangedBody(it) }
      return false
    }
    var started = false
    var shouldCleanupCancelledStart = false
    synchronized(lock) {
      if (gen == generation) {
        state = PlaybackState.PLAYING
        activeLoopGeneration = gen
        started = true
      } else if (state != PlaybackState.PLAYING && state != PlaybackState.LOADING) {
        shouldCleanupCancelledStart = true
      }
    }
    if (!started) {
      if (shouldCleanupCancelledStart) {
        dropAudioFocus()
        unregisterNoisyReceiver()
      }
      return false
    }
    // 一旦登记 activeLoopGeneration = gen，立刻无条件提交音频循环任务：
    // runAudioLoop(gen) 首行自行校验代际与 PLAYING/PAUSED，并在 PAUSED 时停在 waitWhilePaused(gen) 待命。
    audioExecutor.execute { runAudioLoop(gen) }
    registerNoisyReceiver(gen)
    startTicker()
    // 服务与焦点均成功且本会话正式提交 PLAYING 后才写持久化快照，绝不在被取消启动时覆写既有进度。
    persistSnapshotNow(persistPara, persistOff, gen)
    var stillPlaying = false
    var pausedInSameGen = false
    var shouldCleanupLateCancel = false
    synchronized(lock) {
      if (generation == gen && state == PlaybackState.PLAYING) {
        stillPlaying = true
      } else if (generation == gen && state == PlaybackState.PAUSED) {
        pausedInSameGen = true
      } else {
        val waitingTransientGain =
          state == PlaybackState.PAUSED &&
            pauseReason == PauseReason.TRANSIENT_FOCUS &&
            transientResumeSessionId == playbackSessionId &&
            transientResumeGeneration == generation &&
            payload != null
        if (state != PlaybackState.PLAYING && state != PlaybackState.LOADING && !waitingTransientGain) {
          shouldCleanupLateCancel = true
        }
      }
    }
    if (pausedInSameGen) {
      // 同代际已合法进入 PAUSED（pauseInternal 已发 paused 状态）：保留音频焦点与恢复资格，不发过期 playing。
      return true
    }
    if (!stillPlaying) {
      if (shouldCleanupLateCancel) {
        dropAudioFocus()
        unregisterNoisyReceiver()
      }
      return false
    }
    emitStateChanged() // playing
    return true
  }

  /** 阶段 1 认领后在准备阶段失败时释放认领（仅当会话与代际未变、仍为该会话被自己认领）。 */
  private fun releaseContinuationClaim(claimed: Boolean, claimGen: Int, claimSession: Long) {
    if (!claimed) return
    synchronized(lock) {
      if (continuationClaimedSessionId == claimSession &&
        generation == claimGen && playbackSessionId == claimSession
      ) {
        continuationClaimedSessionId = -1L
      }
    }
  }

  /** start() 在服务启动 / 音频焦点失败时清理本次新会话状态，返回 stopped 状态体供通知。 */
  private fun abortStartFailure(gen: Int): Map<String, Any?>? {
    synchronized(lock) {
      if (gen != generation) return null
      clearChapterEndGraceLocked()
      generation += 1
      pendingResumeGeneration = -1
      synthToken += 1
      prefetched = null
      prefetchJob = null
      activeLoopGeneration = -1
      currentTrack = null
      currentSentence = null
      currentPacket = null
      currentTimings = emptyList()
      currentSentenceFrames = 0
      currentPlayedMs = 0L
      currentDurationMs = 0
      currentIndex = -1
      queue = emptyList()
      payload = null
      pauseReason = PauseReason.NONE
      transientResumeSessionId = -1L
      transientResumeGeneration = -1
      lastErrorMessage = null
      state = PlaybackState.STOPPED
      sleepTimerMode = "off"
      sleepDeadlineMs = 0L
      continuationSleepBlocked = false
      appliedGain = 1f
      lastListeningTickMs = SystemClock.elapsedRealtime()
      lock.notifyAll()
      return buildStateBodyLocked()
    }
  }

  /**
   * 按明确的暂停原因暂停播放。
   *
   * 关键顺序：非瞬态原因（用户主动 / 永久失焦 / 耳机拔出 / 定时到期）必须**先于**状态判断
   * 撤销全部瞬态自动恢复资格（含在途恢复代际），这样即使当前已经处于瞬态暂停态，用户再点暂停也能
   * 永久取消焦点回归自动恢复；随后才判断是否处于 PLAYING 执行实际暂停。
   */
  private fun pauseInternal(reason: PauseReason): Boolean {
    var track: AudioTrack? = null
    synchronized(lock) {
      if (reason != PauseReason.TRANSIENT_FOCUS) {
        // 先撤销在途与已建立的恢复资格，再判断状态。
        transientResumeSessionId = -1L
        transientResumeGeneration = -1
        pendingResumeGeneration = -1
        if (state == PlaybackState.PAUSED) {
          pauseReason = reason
        }
      } else if (state == PlaybackState.PAUSED && payload != null && pendingResumeGeneration == generation) {
        // 在途恢复尚未提交 PLAYING 时又遇新的瞬态失焦：中止本次在途恢复，
        // 同时重武装当前会话的瞬态自动恢复资格，等待下一次 AUDIOFOCUS_GAIN 恢复。
        pendingResumeGeneration = -1
        pauseReason = PauseReason.TRANSIENT_FOCUS
        transientResumeSessionId = playbackSessionId
        transientResumeGeneration = generation
      }
      if (state != PlaybackState.PLAYING) return false
      // 暂停前先结算本段真实播放帧，防止句尾 / 暂停窗口少记。
      settleListeningFramesLocked(payload)
      state = PlaybackState.PAUSED
      pauseReason = reason
      pendingResumeGeneration = -1
      if (reason == PauseReason.TRANSIENT_FOCUS) {
        // 仅瞬态失焦暂停建立自动恢复资格（绑定当前会话号 + 代际）。
        transientResumeSessionId = playbackSessionId
        transientResumeGeneration = generation
      }
      track = currentTrack
      appliedGain = 1f
      lastListeningTickMs = SystemClock.elapsedRealtime()
      try {
        track?.setVolume(1f)
      } catch (_: Throwable) {
      }
      try {
        track?.pause()
      } catch (_: Throwable) {
      }
      lock.notifyAll()
      // pause 后重算剩余时间（定时器保持 deadline 不变，由 ticker 继续推进）
    }
    persistCurrentPosition()
    emitStateChanged()
    val progress = synchronized(lock) { buildProgressLocked() }
    if (progress != null) emitProgress(progress)
    return true
  }

  /** 用户显式暂停：永久撤销瞬态自动恢复资格。 */
  fun pause(): Boolean = pauseInternal(PauseReason.USER)

  /** 用户显式恢复：撤销瞬态自动恢复资格后走统一恢复流程。 */
  fun resume(): Boolean = resumeInternal()

  /**
   * 统一恢复入口。
   *
   * - 焦点回归自动恢复（`fromTransientFocus = true`）：要求仍处于 TRANSIENT_FOCUS 暂停且会话号 / 代际匹配；
   * - 用户显式恢复：立即清除瞬态恢复资格；
   * - 申请前台服务 / 音频焦点期间若用户又暂停或切走会话（`pendingResumeGeneration` 被清 / 代际变化），
   *   本次在途恢复会被安全拦截并释放刚拿到的音频焦点。
   */
  private fun resumeInternal(
    expectedSessionId: Long? = null,
    expectedGeneration: Int? = null,
    fromTransientFocus: Boolean = false
  ): Boolean {
    var resumeGen = -1
    synchronized(lock) {
      if (state != PlaybackState.PAUSED || payload == null) return false
      if (fromTransientFocus) {
        if (pauseReason != PauseReason.TRANSIENT_FOCUS) return false
        if (expectedSessionId != null && expectedSessionId != playbackSessionId) return false
        if (expectedGeneration != null && expectedGeneration != generation) return false
      } else {
        transientResumeSessionId = -1L
        transientResumeGeneration = -1
      }
      resumeGen = generation
      pendingResumeGeneration = resumeGen
    }
    // 先确保前台服务可用，再申请音频焦点；任一失败都保持暂停、不进入播放态。
    if (!startPlaybackService(resumeGen)) {
      var errorBody: Map<String, Any?>? = null
      synchronized(lock) {
        if (pendingResumeGeneration == resumeGen) {
          pendingResumeGeneration = -1
          if (state == PlaybackState.PAUSED && generation == resumeGen) {
            val p = payload
            errorBody = mapOf(
              "code" to "FGS_START_FAILED",
              "message" to "未能启动后台播放服务，请稍后再试",
              "bookId" to p?.bookId,
              "voiceId" to p?.voiceId,
              "playbackSessionId" to playbackSessionId
            )
          }
        }
      }
      errorBody?.let { emitErrorBody(it) }
      return false
    }
    val stillPendingBeforeFocus = synchronized(lock) {
      val ok = state == PlaybackState.PAUSED && payload != null &&
        pendingResumeGeneration == resumeGen && generation == resumeGen
      if (!ok && pendingResumeGeneration == resumeGen) {
        pendingResumeGeneration = -1
      }
      ok
    }
    if (!stillPendingBeforeFocus) return false
    if (!requestAudioFocus()) {
      var errorBody: Map<String, Any?>? = null
      synchronized(lock) {
        if (pendingResumeGeneration == resumeGen) {
          pendingResumeGeneration = -1
          if (state == PlaybackState.PAUSED && generation == resumeGen) {
            appliedGain = 1f
            pauseReason = PauseReason.NONE
            transientResumeSessionId = -1L
            transientResumeGeneration = -1
            lastListeningTickMs = SystemClock.elapsedRealtime()
            val p = payload
            errorBody = mapOf(
              "code" to "AUDIO_FOCUS_DENIED",
              "message" to "未能获取音频焦点，请稍后再试",
              "bookId" to p?.bookId,
              "voiceId" to p?.voiceId,
              "playbackSessionId" to playbackSessionId
            )
          }
        }
      }
      errorBody?.let { emitErrorBody(it) }
      return false
    }
    var resumeLoopGen = -1
    var proceed = false
    var shouldDropFocus = false
    synchronized(lock) {
      if (state == PlaybackState.PAUSED && payload != null &&
        pendingResumeGeneration == resumeGen && generation == resumeGen
      ) {
        pauseReason = PauseReason.NONE
        transientResumeSessionId = -1L
        transientResumeGeneration = -1
        pendingResumeGeneration = -1
        state = PlaybackState.PLAYING
        val now = SystemClock.elapsedRealtime()
        lastListeningTickMs = now
        val gen = generation
        appliedGain = 1f
        val activeTrack = currentTrack
        if (activeLoopGeneration == gen) {
          // 音频循环仍在（停在本句等待或句间等待）：恢复已有 AudioTrack 或直接唤醒即可，绝不重复起循环
          if (activeTrack != null) {
            val gain = computeSleepGainLocked(now)
            appliedGain = gain
            try {
              activeTrack.setVolume(gain)
            } catch (_: Throwable) {
            }
            try {
              activeTrack.play()
            } catch (_: Throwable) {
            }
          } else {
            appliedGain = 1f
          }
          lock.notifyAll()
        } else {
          // 暂停期间发生了 seek/next/prev/setVoice：旧循环已退出，重新起一个
          activeLoopGeneration = gen
          resumeLoopGen = gen
        }
        proceed = true
      } else {
        if (pendingResumeGeneration == resumeGen) pendingResumeGeneration = -1
        // 并发 stop() / onForegroundServiceStartFailed() 已退出播放态：释放本次刚拿到的音频焦点；
        // 若已被新会话接管（PLAYING / LOADING），绝不误释。
        val waitingTransientGain =
          state == PlaybackState.PAUSED &&
            pauseReason == PauseReason.TRANSIENT_FOCUS &&
            transientResumeSessionId == playbackSessionId &&
            transientResumeGeneration == generation &&
            payload != null
        if (state != PlaybackState.PLAYING && state != PlaybackState.LOADING && !waitingTransientGain) {
          shouldDropFocus = true
        }
      }
    }
    if (!proceed) {
      if (shouldDropFocus) dropAudioFocus()
      return false
    }
    if (resumeLoopGen >= 0) audioExecutor.execute { runAudioLoop(resumeLoopGen) }
    registerNoisyReceiver(resumeGen)
    startTicker()
    emitStateChanged()
    return true
  }

  fun stop(): Boolean {
    var oldTrack: AudioTrack? = null
    var hadSession = false
    var persistPara = -1
    var persistOff = 0
    var persistBookId: String? = null
    var persistChapterIndex = 0
    var persistChapterSlot = ""
    synchronized(lock) {
      hadSession = payload != null || state != PlaybackState.IDLE
      val p = payload
      val sentence = currentSentence
      if (p != null && sentence != null) {
        persistBookId = p.bookId
        persistChapterIndex = p.chapterIndex
        persistChapterSlot = p.chapterSlotText
        persistPara = sentence.paragraphIndex
        persistOff = currentLocalCharOffsetLocked() ?: sentence.utf16Start
      }
      generation += 1
      clearChapterEndGraceLocked()
      synthToken += 1
      settleListeningFramesLocked(p, resetTracking = true)
      oldTrack = currentTrack
      currentTrack = null
      currentSentence = null
      currentPacket = null
      currentTimings = emptyList()
      currentSentenceFrames = 0
      currentPlayedMs = 0L
      currentDurationMs = 0
      currentIndex = -1
      queue = emptyList()
      prefetched = null
      prefetchJob = null
      activeLoopGeneration = -1
      pauseReason = PauseReason.NONE
      transientResumeSessionId = -1L
      transientResumeGeneration = -1
      lastErrorMessage = null
      state = PlaybackState.STOPPED
      sleepDeadlineMs = 0L
      sleepTimerMode = "off"
      pendingResumeGeneration = -1
      appliedGain = 1f
      lastListeningTickMs = SystemClock.elapsedRealtime()
      lock.notifyAll()
    }
    if (persistBookId != null && persistPara >= 0) {
      writePrefs(persistBookId!!, persistChapterIndex, persistChapterSlot, persistPara, persistOff, System.currentTimeMillis())
    }
    releaseTrackQuietly(oldTrack)
    dropAudioFocus()
    unregisterNoisyReceiver()
    emitStateChanged() // stopped：Service 监听后退出前台并 stopSelf
    return hadSession
  }

  fun nextSentence(): Boolean {
    val target: Int
    synchronized(lock) {
      if (payload == null || queue.isEmpty()) return false
      if (state != PlaybackState.PLAYING && state != PlaybackState.PAUSED) return false
      target = currentIndex + 1
      if (target < 0 || target >= queue.size) return false
    }
    return jumpTo(target, resetCompleted = false)
  }

  fun prevSentence(): Boolean {
    val target: Int
    synchronized(lock) {
      if (payload == null || queue.isEmpty()) return false
      if (state != PlaybackState.PLAYING && state != PlaybackState.PAUSED) return false
      target = currentIndex - 1
      if (target < 0 || target >= queue.size) return false
    }
    return jumpTo(target, resetCompleted = false)
  }

  fun seekToParagraph(paragraphIndex: Int, utf16Offset: Int): Boolean {
    val target: Int
    synchronized(lock) {
      if (payload == null || queue.isEmpty()) return false
      if (state != PlaybackState.PLAYING && state != PlaybackState.PAUSED) return false
      target = resolveStartIndex(queue, paragraphIndex, utf16Offset)
      if (target < 0 || target >= queue.size) return false
    }
    return jumpTo(target, resetCompleted = true)
  }

  /**
   * 切换音色：先加载引擎新音色（失败不打断当前播放），成功后作废预合成并从当前句重新播放。
   */
  fun setVoice(voiceId: String): Boolean {
    if (GlintTtsConstants.findVoice(voiceId) == null) return false
    if (!GlintTtsNativeBridge.isNativeAvailable) return false
    if (!engineManager.isVoiceInstalled(voiceId)) return false
    val alreadyActive = engineManager.activeVoiceId == voiceId && engineManager.hasEngine()
    if (!alreadyActive) {
      if (!engineManager.setVoice(voiceId)) return false
    }

    var oldTrack: AudioTrack? = null
    var startLoopGen = -1
    var persistPara = -1
    var persistOff = 0
    var persistBookId: String? = null
    var persistChapterIndex = 0
    var persistChapterSlot = ""
    var finalizeStop = false
    var stateBody: Map<String, Any?>? = null
    synchronized(lock) {
      val p = payload
      if (p == null) {
        // 尚无会话：仅切换引擎音色
        prefetched = null
        prefetchJob = null
        synthToken += 1
        stateBody = buildStateBodyLocked()
      } else if (p.voiceId == voiceId) {
        stateBody = buildStateBodyLocked()
      } else {
        val pendingGrace = chapterEndGraceRunnable != null
        payload = p.copy(voiceId = voiceId)
        generation += 1
        pendingResumeGeneration = -1
        clearChapterEndGraceLocked()
        synthToken += 1
        settleListeningFramesLocked(p, resetTracking = true)
        oldTrack = currentTrack
        currentTrack = null
        currentSentence = null
        currentPacket = null
        currentTimings = emptyList()
        currentSentenceFrames = 0
        currentPlayedMs = 0L
        currentDurationMs = 0
        prefetched = null
        prefetchJob = null
        lastListeningTickMs = SystemClock.elapsedRealtime()
        appliedGain = 1f
        val idx = currentIndex
        if (idx in queue.indices) {
          persistPara = queue[idx].paragraphIndex
          persistOff = queue[idx].utf16Start
          persistBookId = p.bookId
          persistChapterIndex = p.chapterIndex
          persistChapterSlot = p.chapterSlotText
        }
        if (state == PlaybackState.PLAYING) {
          activeLoopGeneration = generation
          startLoopGen = generation
        } else {
          activeLoopGeneration = -1
          if (pendingGrace && state == PlaybackState.LOADING) {
            // 章节宽限期内切音色：立即收尾为 stopped，避免 Service 长期停留在 loading
            state = PlaybackState.STOPPED
            finalizeStop = true
          }
        }
        stateBody = buildStateBodyLocked()
      }
    }
    releaseTrackQuietly(oldTrack)
    if (persistBookId != null && persistPara >= 0) {
      writePrefs(persistBookId!!, persistChapterIndex, persistChapterSlot, persistPara, persistOff, System.currentTimeMillis())
    }
    if (startLoopGen >= 0) audioExecutor.execute { runAudioLoop(startLoopGen) }
    if (finalizeStop) {
      dropAudioFocus()
      unregisterNoisyReceiver()
    }
    stateBody?.let { emitStateChangedBody(it) }
    return true
  }

  /**
   * 删除音色后的播放侧串行协调（必须在 commandExecutor 上调用，与播放控制命令串行）。
   *
   * - 活跃播放会话正在使用该音色：安全切回默认音色（刷新 payload.voiceId / 清预合成 / 通知状态），返回默认音色；
   * - 无活跃会话但引擎正驻留该音色：释放旧句柄并将 activeVoiceId 归位默认音色（不加载模型），返回默认音色；
   * - 其他情况：不加载任何模型，返回 null（JS 侧结合偏好表回退）。
   */
  fun handleVoiceDeleted(voiceId: String): VoiceDeleteCoordination {
    val sessionUsesVoice = synchronized(lock) {
      val p = payload
      p != null && p.voiceId == voiceId &&
        (state == PlaybackState.PLAYING || state == PlaybackState.PAUSED || state == PlaybackState.LOADING)
    }
    if (sessionUsesVoice) {
      val switched = engineManager.setVoice(GlintTtsConstants.DEFAULT_VOICE_ID)
      var stateBody: Map<String, Any?>? = null
      synchronized(lock) {
        val p = payload
        if (p != null && p.voiceId == voiceId) {
          if (switched) {
            payload = p.copy(voiceId = GlintTtsConstants.DEFAULT_VOICE_ID)
          }
          prefetched = null
          prefetchJob = null
          synthToken += 1
          stateBody = buildStateBodyLocked()
        }
      }
      stateBody?.let { emitStateChangedBody(it) }
      // 切回默认音色失败时必须明确回报 FALLBACK_FAILED，禁止静默放行删除在用音色。
      return if (switched) VoiceDeleteCoordination.FALLBACK_SUQING else VoiceDeleteCoordination.FALLBACK_FAILED
    }
    if (engineManager.hasEngine() && engineManager.activeVoiceId == voiceId) {
      engineManager.releaseIfActiveVoice(voiceId)
      return VoiceDeleteCoordination.FALLBACK_SUQING
    }
    return VoiceDeleteCoordination.NOT_USING
  }

  /**
   * 设置倍速（0.25..4.0）：作废预合成缓存，从下一句生效，不打断当前句、不变调，也不破坏睡前淡出音量。
   * 仅对有效活跃会话（PLAYING / PAUSED / LOADING）生效，绝不把 stop() 后的残余 payload 误当活跃会话；
   * 传入 expectedSessionId 时必须与当前会话号一致，防止跨书 / 过期会话控制命令打到新会话。
   */
  fun setSpeed(speed: Double, expectedSessionId: Long? = null): Boolean {
    if (!speed.isFinite() || speed < 0.25 || speed > 4.0) return false
    var stateBody: Map<String, Any?>? = null
    synchronized(lock) {
      val p = payload ?: return false
      val hasActiveSession = state == PlaybackState.PLAYING ||
        state == PlaybackState.PAUSED ||
        state == PlaybackState.LOADING
      if (!hasActiveSession) return false
      if (expectedSessionId != null && expectedSessionId > 0L && playbackSessionId != expectedSessionId) {
        return false
      }
      if (p.speed != speed) {
        payload = p.copy(speed = speed)
        synthToken += 1
        prefetched = null
        prefetchJob = null
        lastListeningTickMs = SystemClock.elapsedRealtime()
        stateBody = buildStateBodyLocked()
      }
    }
    stateBody?.let { emitStateChangedBody(it) }
    return true
  }

  /**
   * 定时关闭：`off` / `15m` / `30m` / `45m` / `60m` / `end_of_chapter`。
   * 分钟模式在最后 3 秒线性淡出；`end_of_chapter` 在当前章最后一句播完后停止。
   * 仅对有效活跃会话生效；传入 expectedSessionId 时校验当前会话号，防过期控制命令。
   */
  fun setSleepTimer(mode: String, minutes: Int, expectedSessionId: Long? = null): Boolean {
    val normalized = normalizeSleepMode(mode) ?: return false
    var stateBody: Map<String, Any?>? = null
    synchronized(lock) {
      val p = payload
      val hasActiveSession = p != null && (
        state == PlaybackState.PLAYING ||
          state == PlaybackState.PAUSED ||
          state == PlaybackState.LOADING
        )
      if (!hasActiveSession) return false
      if (expectedSessionId != null && expectedSessionId > 0L && playbackSessionId != expectedSessionId) {
        return false
      }
      val now = SystemClock.elapsedRealtime()
      when (normalized) {
        "off" -> {
          sleepTimerMode = "off"
          sleepDeadlineMs = 0L
          appliedGain = 1f
          try {
            currentTrack?.setVolume(1f)
          } catch (_: Throwable) {
          }
        }
        "end_of_chapter" -> {
          sleepTimerMode = "end_of_chapter"
          sleepDeadlineMs = 0L
          appliedGain = 1f
          try {
            currentTrack?.setVolume(1f)
          } catch (_: Throwable) {
          }
        }
        else -> {
          val mins = if (minutes > 0) minutes else parseSleepMinutes(normalized)
          if (mins <= 0) return false
          sleepTimerMode = normalized
          sleepDeadlineMs = now + mins * 60_000L
          appliedGain = 1f
          try {
            currentTrack?.setVolume(1f)
          } catch (_: Throwable) {
          }
          lock.notifyAll()
        }
      }
      stateBody = buildStateBodyLocked()
    }
    stateBody?.let { emitStateChangedBody(it) }
    return true
  }

  /** 逐书排空整秒并保留不足 1 秒余数（绝不跨书串账）。 */
  fun drainListeningSecondsByBook(): Map<String, Int> {
    synchronized(lock) {
      val result = HashMap<String, Int>()
      val keys = pendingListeningMsByBook.keys.toList()
      for (key in keys) {
        val ms = pendingListeningMsByBook[key] ?: continue
        val secs = (ms / 1000L).toInt()
        if (secs > 0) {
          pendingListeningMsByBook[key] = ms - secs.toLong() * 1000L
          result[key] = secs
        }
      }
      return result
    }
  }

  /** 兼容既有调用：汇总排空所有书的总秒数。 */
  fun drainListeningSeconds(): Int {
    val byBook = drainListeningSecondsByBook()
    var total = 0
    for (secs in byBook.values) total += secs
    return total
  }

  /**
   * 按书结算自上次结算以来 AudioTrack 真实播放的帧并折算为毫秒（调用方必须持有 [lock]）。
   *
   * 不足 1 毫秒的余数分子按书累计（`deltaFrames * 1000L` 对 sampleRate 取余），避免高频短帧句持续少记；
   * `resetTracking = true`（释放音轨 / 切章 / 切换音色）时结算后重置跟踪基准，确保尾段帧完整入账。
   */
  private fun settleListeningFramesLocked(p: ParsedPayload?, resetTracking: Boolean = false) {
    val track = currentTrack
    var deltaFrames = 0L
    if (track != null) {
      val head = try {
        track.playbackHeadPosition.toLong() and 0xFFFFFFFFL
      } catch (_: Throwable) {
        -1L
      }
      if (head >= 0L) {
        deltaFrames = if (lastListeningTrack === track) {
          if (head > lastListeningHeadFrames) head - lastListeningHeadFrames else 0L
        } else {
          if (head > 0L) head else 0L
        }
        lastListeningTrack = track
        lastListeningHeadFrames = head
      }
    }
    if (deltaFrames > 0L && p != null && p.bookId.isNotBlank()) {
      val sr = if (currentSampleRate > 0) currentSampleRate.toLong() else GlintTtsConstants.SAMPLE_RATE.toLong()
      val safeSr = sr.coerceAtLeast(1L)
      // 换采样率时把旧余数钳制到新采样率周期内，避免跨采样率放大误差。
      val carried = (pendingListeningRemainderNumByBook[p.bookId] ?: 0L).coerceAtMost(safeSr - 1L)
      val numerator = carried + deltaFrames * 1000L
      val deltaMs = (numerator / safeSr).coerceIn(0L, MAX_TICK_DELTA_MS)
      if (deltaMs > 0L) {
        pendingListeningMsByBook[p.bookId] = (pendingListeningMsByBook[p.bookId] ?: 0L) + deltaMs
      }
      val remainder = numerator % safeSr
      if (remainder > 0L) {
        pendingListeningRemainderNumByBook[p.bookId] = remainder
      } else {
        pendingListeningRemainderNumByBook.remove(p.bookId)
      }
    }
    if (resetTracking) {
      lastListeningTrack = null
      lastListeningHeadFrames = 0L
    }
  }

  /** JS 写 SQLite 失败时退回秒数到对应书桶，避免丢账。 */
  fun restoreListeningSeconds(bookId: String, seconds: Int): Boolean {
    if (bookId.isBlank() || seconds <= 0) return false
    synchronized(lock) {
      pendingListeningMsByBook[bookId] =
        (pendingListeningMsByBook[bookId] ?: 0L) + seconds.toLong() * 1000L
    }
    return true
  }

  fun getPlaybackSnapshot(): Map<String, Any?> {
    val now = SystemClock.elapsedRealtime()
    val result = HashMap<String, Any?>()
    var queueStartParagraphIndex = 0
    var queueStartLocalCharOffset = 0
    var activeSessionBookId: String? = null
    var activeSessionChapterIndex: Int? = null
    synchronized(lock) {
      val p = payload
      val sentence = currentSentence
      val queueIdx = if (p != null && currentIndex in queue.indices) currentIndex else -1
      val liveLocalOffset = if (sentence != null) {
        currentLocalCharOffsetLocked() ?: sentence.utf16Start
      } else {
        null
      }
      result["state"] = state.wire
      result["bookId"] = p?.bookId
      result["bookTitle"] = p?.bookTitle
      result["chapterIndex"] = p?.chapterIndex
      result["chapterSlot"] = p?.chapterSlotRaw
      result["chapterTitle"] = p?.chapterTitle
      result["paragraphIndex"] = sentence?.paragraphIndex
        ?: if (queueIdx >= 0) queue[queueIdx].paragraphIndex else null
      result["sentenceIndex"] = sentence?.sentenceIndex ?: -1
      result["sentenceUtf16Start"] = sentence?.utf16Start ?: 0
      result["sentenceUtf16End"] = sentence?.utf16End ?: 0
      result["positionMs"] = completedDurationMs + currentPlayedMs
      result["totalSentences"] = queue.size
      result["queueIndex"] = queueIdx
      result["voiceId"] = p?.voiceId ?: engineManager.activeVoiceId
      result["speed"] = p?.speed ?: 1.0
      result["sleepTimerMode"] = sleepTimerMode
      result["sleepTimerMinutes"] = parseSleepMinutes(sleepTimerMode)
      result["sleepTimerRemainingMs"] = if (sleepDeadlineMs > 0L) (sleepDeadlineMs - now).coerceAtLeast(0L) else 0L
      val currentBookPendingMs = if (p != null) {
        pendingListeningMsByBook[p.bookId] ?: 0L
      } else {
        pendingListeningMsByBook.values.sum()
      }
      result["pendingListeningSeconds"] = (currentBookPendingMs / 1000L).toInt().coerceAtLeast(0)
      result["localCharOffset"] = liveLocalOffset
      result["playbackSessionId"] = playbackSessionId
      queueStartParagraphIndex = if (p != null) (queue.getOrNull(queueIdx)?.paragraphIndex ?: 0) else 0
      queueStartLocalCharOffset = if (p != null) (queue.getOrNull(queueIdx)?.utf16Start ?: 0) else 0
      activeSessionBookId = p?.bookId
      activeSessionChapterIndex = p?.chapterIndex
    }

    // 持久化快照字段（SharedPreferences "glint_tts_state"）
    val pBookId = prefs.getString(KEY_BOOK_ID, null)
    val pChapterIndex = prefs.getInt(KEY_CHAPTER_INDEX, -1)
    val pChapterSlot = prefs.getString(KEY_CHAPTER_SLOT, null)
    val pParagraphIndex = prefs.getInt(KEY_PARAGRAPH_INDEX, 0)
    val pLocalCharOffset = prefs.getInt(KEY_LOCAL_CHAR_OFFSET, 0)
    val pUpdatedAtMs = prefs.getLong(KEY_UPDATED_AT_MS, 0L)

    // 只有无活跃会话（bookId 缺失）或历史持久化与当前会话同书同章时，才允许用持久化偏移回填缺失位置；
    // 否则绝不把旧书 / 旧章的持久化偏移混进新会话快照，缺失时回退当前队列起点。
    val persistedMatchesSession = activeSessionBookId == null || (
      pBookId != null &&
        pBookId == activeSessionBookId &&
        pChapterIndex == activeSessionChapterIndex
      )
    if (result["bookId"] == null) result["bookId"] = pBookId
    if (result["chapterIndex"] == null) result["chapterIndex"] = if (pBookId != null) pChapterIndex else null
    if (result["chapterSlot"] == null && pChapterSlot != null) {
      result["chapterSlot"] = pChapterSlot.toIntOrNull() ?: pChapterSlot
    }
    if (result["paragraphIndex"] == null) {
      result["paragraphIndex"] = if (persistedMatchesSession) {
        pParagraphIndex
      } else {
        queueStartParagraphIndex
      }
    }
    if (result["localCharOffset"] == null) {
      val resolvedParagraphIndex = result["paragraphIndex"] as? Int
      result["localCharOffset"] = if (
        activeSessionBookId == null ||
        (persistedMatchesSession && resolvedParagraphIndex == pParagraphIndex)
      ) {
        pLocalCharOffset
      } else {
        queueStartLocalCharOffset
      }
    }
    if (result["bookTitle"] == null) result["bookTitle"] = ""
    if (result["chapterTitle"] == null) result["chapterTitle"] = ""
    result["updatedAtMs"] = pUpdatedAtMs
    result["persistedBookId"] = pBookId
    result["persistedChapterIndex"] = pChapterIndex
    result["persistedChapterSlot"] = pChapterSlot
    result["persistedParagraphIndex"] = pParagraphIndex
    result["persistedLocalCharOffset"] = pLocalCharOffset
    result["persistedUpdatedAtMs"] = pUpdatedAtMs
    return result
  }

  /** 放弃音频焦点（由 stop / 章节结束 / Service 退出时调用，可重复调用）。 */
  fun dropAudioFocus() {
    try {
      audioManager.abandonAudioFocusRequest(focusRequest)
    } catch (_: Throwable) {
    }
  }

  // ---------------------------------------------------------------------------
  // 音频焦点 / 耳机拔出
  // ---------------------------------------------------------------------------

  private fun requestAudioFocus(): Boolean {
    return try {
      audioManager.requestAudioFocus(focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    } catch (_: Throwable) {
      false
    }
  }

  private fun registerNoisyReceiver(expectedGeneration: Int? = null) {
    synchronized(noisyReceiverLock) {
      var reject = false
      synchronized(lock) {
        if (expectedGeneration != null &&
          (generation != expectedGeneration || state != PlaybackState.PLAYING)
        ) {
          reject = true
        } else if (noisyReceiverRegistered) {
          reject = true
        }
      }
      if (reject) return
      try {
        val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          appContext.registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
          appContext.registerReceiver(noisyReceiver, filter)
        }
        noisyReceiverRegistered = true
      } catch (_: Throwable) {
        noisyReceiverRegistered = false
        return
      }
      if (expectedGeneration != null) {
        var rollback = false
        synchronized(lock) {
          if (generation != expectedGeneration &&
            state != PlaybackState.PLAYING &&
            state != PlaybackState.LOADING
          ) {
            rollback = true
          }
        }
        if (rollback) {
          noisyReceiverRegistered = false
          try {
            appContext.unregisterReceiver(noisyReceiver)
          } catch (_: Throwable) {
          }
        }
      }
    }
  }

  private fun unregisterNoisyReceiver() {
    synchronized(noisyReceiverLock) {
      if (!noisyReceiverRegistered) return
      noisyReceiverRegistered = false
      try {
        appContext.unregisterReceiver(noisyReceiver)
      } catch (_: Throwable) {
      }
    }
  }

  private fun startPlaybackService(expectedGeneration: Int): Boolean {
    return try {
      val intent = Intent(appContext, GlintTtsPlaybackService::class.java)
        .setAction(GlintTtsPlaybackService.ACTION_START)
        .putExtra(GlintTtsPlaybackService.EXTRA_GENERATION, expectedGeneration)
      appContext.startForegroundService(intent)
      true
    } catch (_: Throwable) {
      // 后台受限（API 31+ 可能抛 ForegroundServiceStartNotAllowedException）等失败统一返回 false。
      false
    }
  }

  /**
   * 由 GlintTtsPlaybackService 在 startForeground 连续失败时回调：按发起代际识别并忽略过期失败，
   * 命中当前会话 / 待恢复会话时转 ERROR、释放资源并通知 JS。
   */
  fun onForegroundServiceStartFailed(expectedGeneration: Int = -1) {
    // 彻底禁止无代际 / 非法代际失败回调误杀任意新会话：必须携带本次启动的真实代际。
    if (expectedGeneration < 0) return
    var trackToRelease: AudioTrack? = null
    var stateBody: Map<String, Any?>? = null
    var errorBookId: String? = null
    var errorVoiceId: String? = null
    var ignored = false
    synchronized(lock) {
      if (expectedGeneration != generation) {
        // 过期代际的失败回调（期间已开新会话 / 已进入新状态）：直接忽略，绝不误杀新会话。
        ignored = true
      } else {
        val resuming = state == PlaybackState.PAUSED && pendingResumeGeneration == generation &&
          expectedGeneration == generation
        if (state != PlaybackState.PLAYING && state != PlaybackState.LOADING && !resuming) {
          ignored = true
        } else {
          pendingResumeGeneration = -1
          settleListeningFramesLocked(payload, resetTracking = true)
          clearChapterEndGraceLocked()
          generation += 1
          synthToken += 1
          prefetched = null
          prefetchJob = null
          activeLoopGeneration = -1
          trackToRelease = currentTrack
          currentTrack = null
          currentSentence = null
          currentPacket = null
          currentTimings = emptyList()
          currentSentenceFrames = 0
          currentPlayedMs = 0L
          currentDurationMs = 0
          currentIndex = -1
          pauseReason = PauseReason.NONE
          transientResumeSessionId = -1L
          transientResumeGeneration = -1
          appliedGain = 1f
          lastErrorMessage = "未能启动后台播放服务，请稍后再试"
          state = PlaybackState.ERROR
          lastListeningTickMs = SystemClock.elapsedRealtime()
          val p = payload
          errorBookId = p?.bookId
          errorVoiceId = p?.voiceId
          stateBody = buildStateBodyLocked()
          lock.notifyAll()
        }
      }
    }
    if (ignored) return
    releaseTrackQuietly(trackToRelease)
    dropAudioFocus()
    unregisterNoisyReceiver()
    emitError("FGS_START_FAILED", "未能启动后台播放服务，请稍后再试", errorBookId, errorVoiceId)
    stateBody?.let { emitStateChangedBody(it) }
  }

  // ---------------------------------------------------------------------------
  // 主线程 60ms ticker
  // ---------------------------------------------------------------------------

  private val tickRunnable = Runnable { tick() }

  private fun startTicker() {
    mainHandler.post {
      if (!tickerRunning) {
        tickerRunning = true
        mainHandler.postDelayed(tickRunnable, TICK_INTERVAL_MS)
      }
    }
  }

  private fun tick() {
    var stateBody: Map<String, Any?>? = null
    var progress: Map<String, Any?>? = null
    var sleepFinished: Map<String, Any?>? = null
    var shouldPersist = false
    var persistBookId = ""
    var persistChapterIndex = 0
    var persistChapterSlot = ""
    var persistPara = -1
    var persistOff = 0
    var persistAtMs = 0L
    var persistNow = false
    var releaseFocusAfterTick = false

    synchronized(lock) {
      val now = SystemClock.elapsedRealtime()
      val st = state
      val p = payload

      // 有效听书时长：仅 PLAYING、有真实播放会话且 AudioTrack 播放头推进时按真实播放帧累计。
      // 首次合成等待、暂停、停滞空等一律不计；按书分桶归属，绝不串账。
      if (st == PlaybackState.PLAYING && p != null && p.bookId.isNotBlank() &&
        currentTrack != null && currentSentenceFrames > 0
      ) {
        settleListeningFramesLocked(p)
      }
      lastListeningTickMs = now

      // 定时关闭（含章尾 5 秒宽限期内的分钟定时到期处理）
      val inGraceLoading = st == PlaybackState.LOADING && chapterEndGraceRunnable != null
      if (sleepDeadlineMs > 0L && p != null &&
        (st == PlaybackState.PLAYING || st == PlaybackState.PAUSED || inGraceLoading)
      ) {
        val remaining = sleepDeadlineMs - now
        if (remaining <= 0L) {
          // 定时到期：无论 PLAYING / PAUSED / 章尾宽限 LOADING，一律在锁内撤销瞬态自动恢复资格与在途恢复，
          // 防止瞬态失焦暂停期间定时到期后又被焦点回归重新放音。
          transientResumeSessionId = -1L
          transientResumeGeneration = -1
          pendingResumeGeneration = -1
          pauseReason = PauseReason.SLEEP_TIMER
          val expiredMode = sleepTimerMode
          sleepDeadlineMs = 0L
          sleepTimerMode = "off"
          appliedGain = 1f
          try {
            currentTrack?.setVolume(1f)
          } catch (_: Throwable) {
          }
          val sentence = currentSentence
          if (inGraceLoading) {
            // 分钟定时在章尾宽限期内到期：立即取消宽限、置 stopped、绝不重启完整倒计时。
            clearChapterEndGraceLocked()
            continuationSleepBlocked = true
            sleepBlockedSessionId = playbackSessionId
            generation += 1
            synthToken += 1
            state = PlaybackState.STOPPED
            lastListeningTickMs = now
            stateBody = buildStateBodyLocked()
            releaseFocusAfterTick = true
            sleepFinished = mapOf(
              "mode" to expiredMode,
              "bookId" to p.bookId,
              "chapterIndex" to p.chapterIndex,
              "chapterSlot" to p.chapterSlotRaw,
              "playbackSessionId" to playbackSessionId
            )
          } else {
            if (st == PlaybackState.PLAYING) {
              state = PlaybackState.PAUSED
              try {
                currentTrack?.pause()
              } catch (_: Throwable) {
              }
              lock.notifyAll()
              stateBody = buildStateBodyLocked()
              progress = buildProgressLocked()
              if (sentence != null) {
                persistBookId = p.bookId
                persistChapterIndex = p.chapterIndex
                persistChapterSlot = p.chapterSlotText
                persistPara = sentence.paragraphIndex
                persistOff = currentLocalCharOffsetLocked() ?: sentence.utf16Start
                persistAtMs = System.currentTimeMillis()
                persistNow = true
                lastPersistElapsedMs = now
              }
            }
            sleepFinished = mapOf(
              "mode" to expiredMode,
              "bookId" to p.bookId,
              "chapterIndex" to p.chapterIndex,
              "chapterSlot" to p.chapterSlotRaw,
              "playbackSessionId" to playbackSessionId
            )
          }
        } else if (st == PlaybackState.PLAYING) {
          val targetGain = if (remaining <= SLEEP_FADE_MS) {
            (remaining.toDouble() / SLEEP_FADE_MS.toDouble()).coerceIn(0.0, 1.0).toFloat()
          } else {
            1f
          }
          if (targetGain != appliedGain) {
            appliedGain = targetGain
            try {
              currentTrack?.setVolume(targetGain)
            } catch (_: Throwable) {
            }
          }
        }
      } else if (appliedGain != 1f) {
        appliedGain = 1f
        try {
          currentTrack?.setVolume(1f)
        } catch (_: Throwable) {
        }
      }

      // 进度 + 每秒快照
      if (state == PlaybackState.PLAYING && p != null && currentSentence != null && currentTrack != null) {
        progress = buildProgressLocked()
        if (now - lastPersistElapsedMs >= PERSIST_INTERVAL_MS) {
          lastPersistElapsedMs = now
          val sentence = currentSentence
          if (sentence != null) {
            persistBookId = p.bookId
            persistChapterIndex = p.chapterIndex
            persistChapterSlot = p.chapterSlotText
            persistPara = sentence.paragraphIndex
            persistOff = currentLocalCharOffsetLocked() ?: sentence.utf16Start
            persistAtMs = System.currentTimeMillis()
            persistNow = true
          }
        }
      }
    }

    if (releaseFocusAfterTick) {
      dropAudioFocus()
      unregisterNoisyReceiver()
    }
    if (persistNow && persistPara >= 0) {
      writePrefs(persistBookId, persistChapterIndex, persistChapterSlot, persistPara, persistOff, persistAtMs)
    }
    stateBody?.let { emitStateChangedBody(it) }
    progress?.let { emitProgress(it) }
    sleepFinished?.let { emitSleepTimerFinished(it) }

    val keepTicking = synchronized(lock) {
      state == PlaybackState.PLAYING || state == PlaybackState.PAUSED ||
        (state == PlaybackState.LOADING && chapterEndGraceRunnable != null)
    }
    if (keepTicking) {
      mainHandler.postDelayed(tickRunnable, TICK_INTERVAL_MS)
    } else {
      tickerRunning = false
    }
  }

  // ---------------------------------------------------------------------------
  // 音频循环（audioExecutor 单线程）
  // ---------------------------------------------------------------------------

  private fun isGenerationActive(gen: Int): Boolean = synchronized(lock) { gen == generation }

  private fun runAudioLoop(gen: Int) {
    try {
      while (true) {
        val step: StepInfo = synchronized(lock) {
          if (gen != generation) return
          if (state != PlaybackState.PLAYING && state != PlaybackState.PAUSED) return
          val idx = currentIndex
          if (payload == null || idx < 0 || idx >= queue.size) return
          StepInfo(idx, queue[idx])
        }

        val obtained = obtainPacket(step, gen)
        if (obtained == null) {
          if (!isGenerationActive(gen)) return
          failPlayback(gen, "语音合成失败")
          return
        }
        val packet = obtained.packet

        if (packet.status == GlintTtsConstants.STATUS_EMPTY_SENTENCE ||
          (packet.status == GlintTtsConstants.STATUS_OK && packet.pcm16.isEmpty())
        ) {
          // 空句子：静默跳过，不报错不卡死
          if (!skipSentence(step.idx, gen)) return
          continue
        }

        if (packet.status != GlintTtsConstants.STATUS_OK) {
          failPlayback(gen, packet.errorMessage ?: "语音合成失败（错误码 ${packet.status}）")
          return
        }

        if (!waitWhilePaused(gen)) return
        // 当前句进入播放阶段的同时预合成下一句
        submitPrefetch(step.idx + 1, gen)

        val outcome = playSentence(step, packet, obtained.synthToken, gen)
        if (outcome == SentenceOutcome.ABORTED) return
        if (outcome == SentenceOutcome.STALE_TOKEN) {
          // 合成令牌已过期（期间调速 / 换音色）：原地重试当前句，不跳句、不退出循环。
          continue
        }
        if (outcome == SentenceOutcome.FAILED) {
          if (!isGenerationActive(gen)) return
          failPlayback(gen, "音频播放失败")
          return
        }

        // 当前句自然播完
        var chapterDone = false
        var stoppedBySleepTimer = false
        synchronized(lock) {
          if (gen != generation) return
          completedDurationMs += packet.durationMs.coerceAtLeast(0).toLong()
          currentSentence = null
          currentPacket = null
          currentTimings = emptyList()
          currentSentenceFrames = 0
          currentPlayedMs = 0L
          currentDurationMs = 0
          currentTrack = null
          lastListeningTickMs = SystemClock.elapsedRealtime()
          val nextIdx = step.idx + 1
          if (nextIdx >= queue.size) {
            chapterDone = true
            stoppedBySleepTimer = sleepTimerMode == "end_of_chapter"
            if (stoppedBySleepTimer) {
              sleepTimerMode = "off"
              sleepDeadlineMs = 0L
            }
          } else {
            currentIndex = nextIdx
          }
        }
        if (chapterDone) {
          finishChapter(gen, stoppedBySleepTimer, step.sentence)
          return
        }
      }
    } catch (t: Throwable) {
      if (isGenerationActive(gen)) {
        failPlayback(gen, t.message ?: "音频播放异常")
      }
    } finally {
      synchronized(lock) {
        if (activeLoopGeneration == gen) activeLoopGeneration = -1
      }
    }
  }

  /** 跳过空句子；返回 false 表示循环应终止（章节完成或已失效）。 */
  private fun skipSentence(idx: Int, gen: Int): Boolean {
    var chapterDone = false
    var stoppedBySleepTimer = false
    var lastSentence: QueueSentence? = null
    synchronized(lock) {
      if (gen != generation) return false
      val nextIdx = idx + 1
      if (nextIdx >= queue.size) {
        chapterDone = true
        lastSentence = queue.getOrNull(idx)
        stoppedBySleepTimer = sleepTimerMode == "end_of_chapter"
        if (stoppedBySleepTimer) {
          sleepTimerMode = "off"
          sleepDeadlineMs = 0L
        }
      } else {
        currentIndex = nextIdx
      }
    }
    if (chapterDone) {
      finishChapter(gen, stoppedBySleepTimer, lastSentence)
      return false
    }
    return true
  }

  private fun obtainPacket(step: StepInfo, gen: Int): ObtainedPacket? {
    var speed = 1.0
    var tokenAtStart = 0
    var jobToAwait: Future<SynthPacketResult>? = null
    synchronized(lock) {
      if (gen != generation) return null
      val p = payload ?: return null
      speed = p.speed
      tokenAtStart = synthToken
      val pre = prefetched
      if (pre != null && pre.synthToken == tokenAtStart && pre.queueIndex == step.idx) {
        prefetched = null
        return ObtainedPacket(pre.result, tokenAtStart)
      }
      val job = prefetchJob
      if (job != null && job.synthToken == tokenAtStart && job.queueIndex == step.idx) {
        jobToAwait = job.future
      }
    }
    val awaited = jobToAwait
    if (awaited != null) {
      try {
        val result = awaited.get()
        var tokenStillCurrent = false
        var latestSpeed = speed
        synchronized(lock) {
          if (prefetchJob?.future === awaited) prefetchJob = null
          val pre = prefetched
          if (pre != null && pre.queueIndex == step.idx && pre.synthToken == tokenAtStart) {
            prefetched = null
          }
          tokenStillCurrent = gen == generation && tokenAtStart == synthToken
          payload?.let { latestSpeed = it.speed }
        }
        if (!isGenerationActive(gen)) return null
        if (tokenStillCurrent) return ObtainedPacket(result, tokenAtStart)
        // 等待期间发生调速 / 删音色回退等导致 synthToken 递增：丢弃过期预合成结果，按最新语速重新合成。
        speed = latestSpeed
      } catch (_: Throwable) {
        // 预合成任务异常：回退到直接合成
      }
    }
    // 直接合成：返回前在锁内复核令牌（gen 未变且 directToken 仍等于 synthToken）；最多重试 2 次。
    var lastResult: SynthPacketResult? = null
    var lastToken = -1
    var attemptSpeed = speed
    repeat(2) {
      var directToken = 0
      val directSpeed = synchronized(lock) {
        if (gen != generation) return null
        directToken = synthToken
        payload?.speed ?: attemptSpeed
      }
      if (!isGenerationActive(gen)) return null
      val result = engineManager.synthesizeSentence(step.sentence.text, directSpeed, SEED)
      lastResult = result
      lastToken = directToken
      var tokenStillCurrent = false
      var latestSpeed = directSpeed
      synchronized(lock) {
        tokenStillCurrent = gen == generation && directToken == synthToken
        payload?.let { latestSpeed = it.speed }
      }
      if (!isGenerationActive(gen)) return null
      if (tokenStillCurrent) return ObtainedPacket(result, directToken)
      attemptSpeed = latestSpeed
    }
    // 两次尝试间仍被连续调速：把最后一次结果连令牌交回调用方，由 playSentence 复核为 STALE_TOKEN 后原地重试。
    val finalResult = lastResult ?: return null
    return ObtainedPacket(finalResult, lastToken)
  }

  private fun submitPrefetch(index: Int, gen: Int) {
    val plan: PrefetchPlan = synchronized(lock) {
      if (gen != generation) return
      if (state != PlaybackState.PLAYING && state != PlaybackState.PAUSED) return
      if (queue.isEmpty() || index < 0 || index >= queue.size) return
      val p = payload ?: return
      val token = synthToken
      val pre = prefetched
      if (pre != null && pre.synthToken == token && pre.queueIndex == index) return
      val job = prefetchJob
      if (job != null && job.synthToken == token && job.queueIndex == index && !job.future.isDone) return
      PrefetchPlan(queue[index], p.speed, token)
    }
    val future = synthExecutor.submit<SynthPacketResult> {
      val result = engineManager.synthesizeSentence(plan.sentence.text, plan.speed, SEED)
      synchronized(lock) {
        if (generation == gen && synthToken == plan.token) {
          prefetched = PrefetchedSynth(plan.token, index, result)
        }
      }
      result
    }
    synchronized(lock) {
      if (generation == gen && synthToken == plan.token) {
        prefetchJob = PrefetchJob(plan.token, index, future)
      }
    }
  }

  private fun waitWhilePaused(gen: Int): Boolean {
    synchronized(lock) {
      while (gen == generation && state == PlaybackState.PAUSED) {
        try {
          lock.wait(50L)
        } catch (_: InterruptedException) {
          Thread.currentThread().interrupt()
          return false
        }
      }
      return gen == generation && state == PlaybackState.PLAYING
    }
  }

  /**
   * 把一句 PCM 写入新建的 AudioTrack 并阻塞写完整句，随后轮询 head position 直到播完。
   * 每句独立 AudioTrack，baseFrames 归零；进度时钟见 [buildProgressLocked]。
   */
  private fun playSentence(step: StepInfo, packet: SynthPacketResult, expectedSynthToken: Int, gen: Int): SentenceOutcome {
    val pcm = packet.pcm16
    if (pcm.isEmpty()) return SentenceOutcome.PLAYED
    val sr = if (packet.sampleRate > 0) packet.sampleRate else GlintTtsConstants.SAMPLE_RATE
    val minBuf = try {
      AudioTrack.getMinBufferSize(sr, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
    } catch (_: Throwable) {
      AudioTrack.ERROR_BAD_VALUE
    }
    if (minBuf <= 0) return SentenceOutcome.FAILED
    // 缓冲取 2 秒（24000 * 2 字节 * 2），避免逐块写入与播放头抖动
    val bufferBytes = maxOf(minBuf, sr * 2 * 2)
    val track = try {
      AudioTrack.Builder()
        .setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        )
        .setAudioFormat(
          AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(sr)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()
        )
        .setBufferSizeInBytes(bufferBytes)
        .setTransferMode(AudioTrack.MODE_STREAM)
        .build()
    } catch (_: Throwable) {
      null
    }
    if (track == null || track.state != AudioTrack.STATE_INITIALIZED) {
      try {
        track?.release()
      } catch (_: Throwable) {
      }
      return SentenceOutcome.FAILED
    }

    synchronized(lock) {
      if (gen != generation) {
        releaseTrackQuietly(track)
        return SentenceOutcome.ABORTED
      }
      if (expectedSynthToken != synthToken) {
        // 合成后在等待暂停 / 预合成窗口内发生调速 / 换音色：新建音轨尚未接入播放，直接释放并让循环原地重试。
        releaseTrackQuietly(track)
        return SentenceOutcome.STALE_TOKEN
      }
      currentTrack = track
      currentSentence = step.sentence
      currentPacket = packet
      currentTimings = packet.timings
      currentSampleRate = sr
      currentSentenceFrames = pcm.size
      currentDurationMs = packet.durationMs
      currentPlayedMs = 0L
      currentIndex = step.idx
      val gain = computeSleepGainLocked(SystemClock.elapsedRealtime())
      appliedGain = gain
      try {
        track.setVolume(gain)
      } catch (_: Throwable) {
      }
      try {
        if (state == PlaybackState.PLAYING) {
          track.play()
        } else {
          track.pause()
        }
      } catch (_: Throwable) {
        cleanupTrack(track)
        return if (isGenerationActive(gen)) SentenceOutcome.FAILED else SentenceOutcome.ABORTED
      }
    }

    persistSnapshotNow(step.sentence.paragraphIndex, step.sentence.utf16Start)

    // 真实播放耗时（仅 PLAYING 时累计；暂停期间不计入），用于尾帧停滞保护
    var playedElapsedMs = 0L
    var lastClockMs = SystemClock.elapsedRealtime()

    // 阻塞分块写入（阻塞写操作在音频线执行，不占用主线程）
    var offset = 0
    val chunk = maxOf(2400, sr / 5)
    var zeroWriteCount = 0
    while (offset < pcm.size) {
      val waitBeginMs = SystemClock.elapsedRealtime()
      if (!waitWhilePaused(gen)) {
        cleanupTrack(track)
        return SentenceOutcome.ABORTED
      }
      val tickNow = SystemClock.elapsedRealtime()
      if (tickNow - waitBeginMs > PAUSE_CLOCK_RESET_MS) {
        // 刚从暂停恢复：重置时钟基准，暂停时间不计入 playedElapsedMs
        lastClockMs = tickNow
      } else {
        playedElapsedMs += (tickNow - lastClockMs).coerceAtLeast(0L)
        lastClockMs = tickNow
      }
      val count = minOf(chunk, pcm.size - offset)
      val written = try {
        track.write(pcm, offset, count, AudioTrack.WRITE_BLOCKING)
      } catch (_: Throwable) {
        AudioTrack.ERROR_INVALID_OPERATION
      }
      if (written < 0) {
        cleanupTrack(track)
        return if (isGenerationActive(gen)) SentenceOutcome.FAILED else SentenceOutcome.ABORTED
      }
      if (written == 0) {
        zeroWriteCount += 1
        if (zeroWriteCount > 200 || !isGenerationActive(gen)) {
          cleanupTrack(track)
          return if (isGenerationActive(gen)) SentenceOutcome.FAILED else SentenceOutcome.ABORTED
        }
        try {
          Thread.sleep(5L)
        } catch (_: InterruptedException) {
          cleanupTrack(track)
          return SentenceOutcome.ABORTED
        }
        continue
      }
      zeroWriteCount = 0
      offset += written
    }

    // 等待真实发声头指针走到句尾（带播放头停滞保护：部分硬件/蓝牙在尾帧对齐时会停在 totalFrames 前不再推进）
    val totalFrames = pcm.size.toLong()
    val sampleRate = sr.toLong().coerceAtLeast(1L)
    val expectedDurationMs = if (packet.durationMs > 0) {
      packet.durationMs.toLong()
    } else {
      totalFrames * 1000L / sampleRate
    }
    var lastHead = -1L
    var lastHeadAdvanceMs = SystemClock.elapsedRealtime()
    while (true) {
      val waitBeginMs = SystemClock.elapsedRealtime()
      if (!waitWhilePaused(gen)) {
        cleanupTrack(track)
        return SentenceOutcome.ABORTED
      }
      val tickNow = SystemClock.elapsedRealtime()
      if (tickNow - waitBeginMs > PAUSE_CLOCK_RESET_MS) {
        // 刚从暂停恢复：重置单次时钟基准，绝不把暂停时间算入超时
        lastClockMs = tickNow
        lastHeadAdvanceMs = tickNow
      } else {
        playedElapsedMs += (tickNow - lastClockMs).coerceAtLeast(0L)
        lastClockMs = tickNow
      }
      val head = try {
        track.playbackHeadPosition.toLong() and 0xFFFFFFFFL
      } catch (_: Throwable) {
        0L
      }
      if (head >= totalFrames) break
      if (head != lastHead) {
        lastHead = head
        lastHeadAdvanceMs = tickNow
      } else if (tickNow - lastHeadAdvanceMs >= TAIL_STALL_MS &&
        playedElapsedMs >= expectedDurationMs + TAIL_STALL_SLACK_MS
      ) {
        // 播放头停滞且真实播放耗时已明显超过预期时长：判定为硬件尾帧停滞，安全跳出进入下一句
        break
      }
      try {
        Thread.sleep(8L)
      } catch (_: InterruptedException) {
        cleanupTrack(track)
        return SentenceOutcome.ABORTED
      }
    }
    cleanupTrack(track)
    return SentenceOutcome.PLAYED
  }

  private fun cleanupTrack(track: AudioTrack) {
    synchronized(lock) {
      if (currentTrack === track) {
        // 句尾释放前先结算本句最后一段真实播放帧，避免每句少记一截。
        settleListeningFramesLocked(payload, resetTracking = true)
        currentTrack = null
      }
    }
    releaseTrackQuietly(track)
  }

  private fun releaseTrackQuietly(track: AudioTrack?) {
    if (track == null) return
    try {
      track.pause()
    } catch (_: Throwable) {
    }
    try {
      track.flush()
    } catch (_: Throwable) {
    }
    try {
      track.stop()
    } catch (_: Throwable) {
    }
    try {
      track.release()
    } catch (_: Throwable) {
    }
  }

  private fun finishChapter(gen: Int, stoppedBySleepTimer: Boolean, lastSentence: QueueSentence?) {
    var trackToRelease: AudioTrack? = null
    var chapterBody: Map<String, Any?>? = null
    var stateBody: Map<String, Any?>? = null
    var sleepBody: Map<String, Any?>? = null
    var graceRunnable: Runnable? = null
    var persistBookId = ""
    var persistChapterIndex = 0
    var persistChapterSlot = ""
    var persistPara = -1
    var persistOff = 0
    synchronized(lock) {
      if (gen != generation) return
      val p = payload ?: return
      clearChapterEndGraceLocked()
      generation += 1
      synthToken += 1
      prefetched = null
      prefetchJob = null
      activeLoopGeneration = -1
      settleListeningFramesLocked(p, resetTracking = true)
      trackToRelease = currentTrack
      currentTrack = null
      currentSentence = null
      currentPacket = null
      currentTimings = emptyList()
      currentSentenceFrames = 0
      currentPlayedMs = 0L
      currentDurationMs = 0
      currentIndex = -1
      pauseReason = PauseReason.NONE
      transientResumeSessionId = -1L
      transientResumeGeneration = -1
      appliedGain = 1f
      pendingResumeGeneration = -1
      // 定时关闭：立即 stopped 退出前台；正常章尾：保持 loading 与前台服务存活，等待 JS 启动下一章
      state = if (stoppedBySleepTimer) PlaybackState.STOPPED else PlaybackState.LOADING
      if (stoppedBySleepTimer) {
        // 会话级阻断：end_of_chapter 到期终止的会话后续任何续播请求一律拒绝。
        continuationSleepBlocked = true
        sleepBlockedSessionId = playbackSessionId
      }
      lastListeningTickMs = SystemClock.elapsedRealtime()
      if (lastSentence != null) {
        persistBookId = p.bookId
        persistChapterIndex = p.chapterIndex
        persistChapterSlot = p.chapterSlotText
        persistPara = lastSentence.paragraphIndex
        persistOff = lastSentence.utf16End
      }
      chapterBody = mapOf(
        "bookId" to p.bookId,
        "chapterIndex" to p.chapterIndex,
        "chapterSlot" to p.chapterSlotRaw,
        "chapterTitle" to p.chapterTitle,
        "stoppedBySleepTimer" to stoppedBySleepTimer,
        "playbackSessionId" to playbackSessionId
      )
      if (stoppedBySleepTimer) {
        sleepBody = mapOf(
          "mode" to "end_of_chapter",
          "bookId" to p.bookId,
          "chapterIndex" to p.chapterIndex,
          "chapterSlot" to p.chapterSlotRaw,
          "playbackSessionId" to playbackSessionId
        )
      } else {
        // 宽限收尾与当前代际绑定：5 秒内 start() 递增 generation 即自动失效
        val boundGen = generation
        val runnable = Runnable { expireChapterEndGrace(boundGen) }
        chapterEndGraceRunnable = runnable
        graceRunnable = runnable
      }
      stateBody = buildStateBodyLocked()
      lock.notifyAll()
    }
    if (persistPara >= 0) {
      writePrefs(persistBookId, persistChapterIndex, persistChapterSlot, persistPara, persistOff, System.currentTimeMillis())
    }
    releaseTrackQuietly(trackToRelease)
    if (stoppedBySleepTimer) {
      dropAudioFocus()
      unregisterNoisyReceiver()
      // 先通知状态 stopped，再通知章节完成与定时结束：Service 收到 stopped 后退出前台
      stateBody?.let { emitStateChangedBody(it) }
      chapterBody?.let { emitChapterCompleted(it) }
      sleepBody?.let { emitSleepTimerFinished(it) }
    } else {
      // 正常章尾：先挂宽限定时器，再通知 loading + onChapterCompleted，JS 可在回调里零重启续播下一章
      graceRunnable?.let { mainHandler.postDelayed(it, CHAPTER_END_GRACE_MS) }
      stateBody?.let { emitStateChangedBody(it) }
      chapterBody?.let { emitChapterCompleted(it) }
    }
  }

  /**
   * 章节自然结束 5 秒宽限到期：JS 仍未启动下一章时彻底收尾（STOPPED + 释放焦点/耳机监听），
   * 由 Service 收到 stopped 后正常退前台并 stopSelf。
   */
  private fun expireChapterEndGrace(gen: Int) {
    var stateBody: Map<String, Any?>? = null
    synchronized(lock) {
      if (gen != generation) return
      if (state != PlaybackState.LOADING) return
      chapterEndGraceRunnable = null
      generation += 1
      synthToken += 1
      settleListeningFramesLocked(payload, resetTracking = true)
      pendingResumeGeneration = -1
      state = PlaybackState.STOPPED
      appliedGain = 1f
      lastListeningTickMs = SystemClock.elapsedRealtime()
      stateBody = buildStateBodyLocked()
    }
    dropAudioFocus()
    unregisterNoisyReceiver()
    stateBody?.let { emitStateChangedBody(it) }
  }

  /**
   * 带原生原子条件的末章收尾停播：仅当当前会话号、章号与 5 秒章尾宽限态全部匹配时才收尾，
   * 绝不误停并发刚启动的新会话 / 新章节。
   */
  fun stopIfChapterEndGrace(expectedSessionId: Long, expectedChapterIndex: Int): Boolean {
    if (expectedSessionId <= 0L) return false
    var stateBody: Map<String, Any?>? = null
    synchronized(lock) {
      val p = payload
      if (p == null ||
        playbackSessionId != expectedSessionId ||
        p.chapterIndex != expectedChapterIndex ||
        chapterEndGraceRunnable == null ||
        state != PlaybackState.LOADING
      ) {
        return false
      }
      clearChapterEndGraceLocked()
      generation += 1
      synthToken += 1
      pendingResumeGeneration = -1
      pauseReason = PauseReason.NONE
      transientResumeSessionId = -1L
      transientResumeGeneration = -1
      currentIndex = -1
      queue = emptyList()
      prefetched = null
      prefetchJob = null
      activeLoopGeneration = -1
      sleepTimerMode = "off"
      sleepDeadlineMs = 0L
      lastErrorMessage = null
      state = PlaybackState.STOPPED
      appliedGain = 1f
      lastListeningTickMs = SystemClock.elapsedRealtime()
      stateBody = buildStateBodyLocked()
      lock.notifyAll()
    }
    dropAudioFocus()
    unregisterNoisyReceiver()
    stateBody?.let { emitStateChangedBody(it) }
    return true
  }

  private fun failPlayback(gen: Int, message: String) {
    var trackToRelease: AudioTrack? = null
    var stateBody: Map<String, Any?>? = null
    var errorBody: Map<String, Any?>? = null
    synchronized(lock) {
      if (gen != generation) return
      clearChapterEndGraceLocked()
      generation += 1
      synthToken += 1
      prefetched = null
      prefetchJob = null
      activeLoopGeneration = -1
      settleListeningFramesLocked(payload, resetTracking = true)
      pendingResumeGeneration = -1
      trackToRelease = currentTrack
      currentTrack = null
      currentSentence = null
      currentPacket = null
      currentTimings = emptyList()
      currentSentenceFrames = 0
      currentPlayedMs = 0L
      currentDurationMs = 0
      currentIndex = -1
      pauseReason = PauseReason.NONE
      transientResumeSessionId = -1L
      transientResumeGeneration = -1
      appliedGain = 1f
      state = PlaybackState.ERROR
      lastErrorMessage = message
      lastListeningTickMs = SystemClock.elapsedRealtime()
      stateBody = buildStateBodyLocked()
      val p = payload
      errorBody = mapOf(
        "code" to "SYNTH_FAILED",
        "message" to message,
        "bookId" to p?.bookId,
        "voiceId" to p?.voiceId,
        "playbackSessionId" to playbackSessionId
      )
      lock.notifyAll()
    }
    releaseTrackQuietly(trackToRelease)
    dropAudioFocus()
    unregisterNoisyReceiver()
    emitErrorBody(errorBody!!)
    emitStateChangedBody(stateBody!!)
  }

  // ---------------------------------------------------------------------------
  // 进度计算 / 快照
  // ---------------------------------------------------------------------------

  private fun computeSleepGainLocked(now: Long): Float {
    if (sleepDeadlineMs <= 0L) return 1f
    val remaining = sleepDeadlineMs - now
    if (remaining <= 0L) return 0f
    if (remaining < SLEEP_FADE_MS) {
      return (remaining.toDouble() / SLEEP_FADE_MS.toDouble()).coerceIn(0.0, 1.0).toFloat()
    }
    return 1f
  }

  private fun buildStateBodyLocked(): Map<String, Any?> {
    val p = payload
    val now = SystemClock.elapsedRealtime()
    return mapOf(
      "state" to state.wire,
      "bookId" to p?.bookId,
      "bookTitle" to p?.bookTitle,
      "chapterIndex" to p?.chapterIndex,
      "chapterSlot" to p?.chapterSlotRaw,
      "chapterTitle" to p?.chapterTitle,
      "voiceId" to (p?.voiceId ?: engineManager.activeVoiceId),
      "speed" to (p?.speed ?: 1.0),
      "error" to if (state == PlaybackState.ERROR) lastErrorMessage else null,
      "sleepTimerMode" to sleepTimerMode,
      "sleepTimerRemainingMs" to if (sleepDeadlineMs > 0L) (sleepDeadlineMs - now).coerceAtLeast(0L) else 0L,
      "playbackSessionId" to playbackSessionId
    )
  }

  private fun buildProgressLocked(): Map<String, Any?>? {
    val p = payload ?: return null
    val sentence = currentSentence ?: return null
    val playing = state == PlaybackState.PLAYING
    val sr = if (currentSampleRate > 0) currentSampleRate else GlintTtsConstants.SAMPLE_RATE
    val frames = currentSentenceFrames.toLong()
    var playedMs = currentPlayedMs
    val track = currentTrack
    if (playing && track != null && frames > 0L) {
      val head = try {
        track.playbackHeadPosition.toLong() and 0xFFFFFFFFL
      } catch (_: Throwable) {
        0L
      }
      val playedFrames = minOf(head, frames).coerceAtLeast(0L)
      playedMs = playedFrames * 1000L / sr.toLong()
      currentPlayedMs = playedMs
    }
    val word = resolveWordRange(sentence, currentTimings, playedMs)
    return mapOf(
      "bookId" to p.bookId,
      "chapterSlot" to p.chapterSlotRaw,
      "chapterIndex" to p.chapterIndex,
      "paragraphIndex" to sentence.paragraphIndex,
      "sentenceUtf16Start" to sentence.utf16Start,
      "sentenceUtf16End" to sentence.utf16End,
      "wordUtf16Start" to word.first,
      "wordUtf16End" to word.second,
      "sentenceIndex" to sentence.sentenceIndex,
      "playing" to playing,
      "positionMs" to (completedDurationMs + playedMs),
      "sentencePlayedMs" to playedMs,
      "sentenceDurationMs" to currentDurationMs,
      "queueIndex" to currentIndex,
      "totalSentences" to queue.size,
      "playbackSessionId" to playbackSessionId
    )
  }

  private fun pickTiming(timings: List<TtsTiming>, playedMs: Long): TtsTiming? {
    if (timings.isEmpty()) return null
    for (t in timings) {
      if (playedMs >= t.startMs.toLong() && playedMs < t.endMs.toLong()) return t
    }
    return if (playedMs < timings.first().startMs.toLong()) timings.first() else timings.last()
  }

  /** 逐词区间（段落内 UTF-16 偏移）：无 timings 时等于整句区间。 */
  private fun resolveWordRange(sentence: QueueSentence, timings: List<TtsTiming>, playedMs: Long): Pair<Int, Int> {
    if (timings.isEmpty()) return sentence.utf16Start to sentence.utf16End
    val t = pickTiming(timings, playedMs) ?: return sentence.utf16Start to sentence.utf16End
    var start = sentence.utf16Start + t.utf16Start
    var end = sentence.utf16Start + t.utf16End
    val minStart = sentence.utf16Start
    val maxEnd = sentence.utf16End
    if (start < minStart) start = minStart
    if (start > maxEnd) start = maxEnd
    if (end < start) end = start
    if (end > maxEnd) end = maxEnd
    if (end <= start) return minStart to maxEnd
    return start to end
  }

  /** 段内 utf16 偏移（用于持久化恢复）：有 timings 用词尾，否则按播放比例估算。 */
  private fun currentLocalCharOffsetLocked(): Int? {
    val sentence = currentSentence ?: return null
    val timings = currentTimings
    if (timings.isNotEmpty()) {
      val t = pickTiming(timings, currentPlayedMs)
      if (t != null) {
        return (sentence.utf16Start + t.utf16End).coerceIn(sentence.utf16Start, sentence.utf16End)
      }
    }
    val duration = currentDurationMs.toLong()
    val frac = if (duration > 0L) {
      (currentPlayedMs.toDouble() / duration.toDouble()).coerceIn(0.0, 1.0)
    } else {
      0.0
    }
    val rel = (sentence.text.length * frac).toInt().coerceIn(0, sentence.utf16End - sentence.utf16Start)
    return (sentence.utf16Start + rel).coerceIn(sentence.utf16Start, sentence.utf16End)
  }

  private fun persistSnapshotNow(
    paragraphIndex: Int,
    localCharOffset: Int,
    expectedGeneration: Int? = null
  ) {
    var bookId: String? = null
    var chapterIndex = 0
    var chapterSlot = ""
    synchronized(lock) {
      if (expectedGeneration != null &&
        (generation != expectedGeneration || state != PlaybackState.PLAYING)
      ) {
        return
      }
      val p = payload ?: return
      bookId = p.bookId
      chapterIndex = p.chapterIndex
      chapterSlot = p.chapterSlotText
    }
    val bid = bookId ?: return
    writePrefs(bid, chapterIndex, chapterSlot, paragraphIndex, localCharOffset, System.currentTimeMillis())
  }

  private fun persistCurrentPosition() {
    var bookId: String? = null
    var chapterIndex = 0
    var chapterSlot = ""
    var para = -1
    var off = 0
    synchronized(lock) {
      val p = payload ?: return
      val sentence = currentSentence ?: return
      bookId = p.bookId
      chapterIndex = p.chapterIndex
      chapterSlot = p.chapterSlotText
      para = sentence.paragraphIndex
      off = currentLocalCharOffsetLocked() ?: sentence.utf16Start
    }
    val bid = bookId
    if (bid != null && para >= 0) {
      writePrefs(bid, chapterIndex, chapterSlot, para, off, System.currentTimeMillis())
    }
  }

  private fun writePrefs(
    bookId: String,
    chapterIndex: Int,
    chapterSlot: String,
    paragraphIndex: Int,
    localCharOffset: Int,
    updatedAtMs: Long
  ) {
    try {
      prefs.edit()
        .putString(KEY_BOOK_ID, bookId)
        .putInt(KEY_CHAPTER_INDEX, chapterIndex)
        .putString(KEY_CHAPTER_SLOT, chapterSlot)
        .putInt(KEY_PARAGRAPH_INDEX, paragraphIndex)
        .putInt(KEY_LOCAL_CHAR_OFFSET, localCharOffset)
        .putLong(KEY_UPDATED_AT_MS, updatedAtMs)
        .apply()
    } catch (_: Throwable) {
    }
  }

  // ---------------------------------------------------------------------------
  // 队列构建 / 载荷解析
  // ---------------------------------------------------------------------------

  private fun buildQueue(parsed: ParsedPayload): List<QueueSentence> {
    val result = ArrayList<QueueSentence>()
    for (paragraph in parsed.paragraphs) {
      val text = paragraph.text
      if (text.isBlank()) continue
      val splits = engineManager.splitSentences(text, MAX_SENTENCE_CHARS)
      if (splits.isEmpty()) {
        // 原生切句不可用/返回空时的兜底：整段作为一句（不手写正则切句）
        result.add(
          QueueSentence(
            paragraphIndex = paragraph.paragraphIndex,
            sentenceIndex = 0,
            text = text,
            utf16Start = 0,
            utf16End = text.length
          )
        )
        continue
      }
      var sentenceIndex = 0
      for (s in splits) {
        val start = s.utf16Start.coerceIn(0, text.length)
        val end = s.utf16End.coerceIn(start, text.length)
        if (end <= start) continue
        result.add(
          QueueSentence(
            paragraphIndex = paragraph.paragraphIndex,
            sentenceIndex = sentenceIndex,
            text = s.text,
            utf16Start = start,
            utf16End = end
          )
        )
        sentenceIndex += 1
      }
    }
    return result
  }

  private fun resolveStartIndex(list: List<QueueSentence>, paragraphIndex: Int, utf16Offset: Int): Int {
    if (list.isEmpty()) return -1
    var firstInParagraph = -1
    var firstAfterParagraph = -1
    for (i in list.indices) {
      val s = list[i]
      if (s.paragraphIndex == paragraphIndex) {
        if (firstInParagraph < 0) firstInParagraph = i
        if (s.utf16End > utf16Offset) return i
      } else if (s.paragraphIndex > paragraphIndex && firstAfterParagraph < 0) {
        firstAfterParagraph = i
      }
    }
    if (firstInParagraph >= 0) return firstInParagraph
    if (firstAfterParagraph >= 0) return firstAfterParagraph
    return 0
  }

  private fun jumpTo(target: Int, resetCompleted: Boolean): Boolean {
    var oldTrack: AudioTrack? = null
    var startLoopGen = -1
    var persistPara = 0
    var persistOff = 0
    synchronized(lock) {
      if (payload == null || target < 0 || target >= queue.size) return false
      generation += 1
      pendingResumeGeneration = -1
      synthToken += 1
      settleListeningFramesLocked(payload, resetTracking = true)
      oldTrack = currentTrack
      currentTrack = null
      currentSentence = null
      currentPacket = null
      currentTimings = emptyList()
      currentSentenceFrames = 0
      currentPlayedMs = 0L
      currentDurationMs = 0
      prefetched = null
      prefetchJob = null
      currentIndex = target
      if (resetCompleted) completedDurationMs = 0L
      lastListeningTickMs = SystemClock.elapsedRealtime()
      appliedGain = 1f
      val sentence = queue[target]
      persistPara = sentence.paragraphIndex
      persistOff = sentence.utf16Start
      if (state == PlaybackState.PLAYING) {
        activeLoopGeneration = generation
        startLoopGen = generation
      } else {
        activeLoopGeneration = -1
      }
    }
    releaseTrackQuietly(oldTrack)
    persistSnapshotNow(persistPara, persistOff)
    if (startLoopGen >= 0) audioExecutor.execute { runAudioLoop(startLoopGen) }
    return true
  }

  private fun isMinuteSleepTimerMode(mode: String): Boolean {
    return mode == "15m" || mode == "30m" || mode == "45m" || mode == "60m"
  }

  /**
   * 睡眠定时纯会话级语义：
   * - 跨章续播（`isChapterContinuation == true`）：续播请求不得通过迟到的 TS payload 重建 / 延长定时，
   *   只保留原生当前仍有效的定时（分钟定时已过期或当前已为 off 时保持 off 与 0）；
   * - 普通新播放（`isChapterContinuation == false`）：绝不继承上一会话的 `sleepDeadlineMs`，
   *   始终按本次 `p.sleepTimerMode` 重新初始化（分钟档按 now 现算）。
   */
  private fun applySleepTimerFromPayloadLocked(p: ParsedPayload, now: Long) {
    if (p.isChapterContinuation) {
      when {
        sleepTimerMode == "off" -> {
          sleepDeadlineMs = 0L
        }
        isMinuteSleepTimerMode(sleepTimerMode) -> {
          if (sleepDeadlineMs <= now) {
            sleepTimerMode = "off"
            sleepDeadlineMs = 0L
          }
        }
        sleepTimerMode == "end_of_chapter" -> {
          sleepDeadlineMs = 0L
        }
        else -> {
          sleepTimerMode = "off"
          sleepDeadlineMs = 0L
        }
      }
      return
    }
    val mode = normalizeSleepMode(p.sleepTimerMode) ?: "off"
    when (mode) {
      "off" -> {
        sleepTimerMode = "off"
        sleepDeadlineMs = 0L
      }
      "end_of_chapter" -> {
        sleepTimerMode = "end_of_chapter"
        sleepDeadlineMs = 0L
      }
      else -> {
        val mins = if (p.sleepTimerMinutes > 0) p.sleepTimerMinutes else parseSleepMinutes(mode)
        if (mins <= 0) {
          sleepTimerMode = "off"
          sleepDeadlineMs = 0L
        } else {
          sleepTimerMode = mode
          sleepDeadlineMs = now + mins * 60_000L
        }
      }
    }
  }

  private fun parsePayload(raw: Map<String, Any?>): ParsedPayload? {
    val rawParagraphs = raw["paragraphs"]
    val paragraphList: List<*> = rawParagraphs as? List<*> ?: return null
    val paragraphs = ArrayList<ParagraphPayload>(paragraphList.size)
    for ((listIndex, item) in paragraphList.withIndex()) {
      val map = item as? Map<*, *> ?: continue
      val text = (map["text"] as? String) ?: ""
      val paragraphIndex = (map["paragraphIndex"] as? Number)?.toInt() ?: listIndex
      paragraphs.add(ParagraphPayload(paragraphIndex, text))
    }
    if (paragraphs.isEmpty()) return null

    val bookId = asString(raw["bookId"], "")
    val rawSlot = raw["chapterSlot"]
    val slotText = when (rawSlot) {
      is Number -> asNumberText(rawSlot)
      is String -> rawSlot
      else -> ""
    }
    val voiceIdRaw = asString(raw["voiceId"], GlintTtsConstants.DEFAULT_VOICE_ID)
    val voiceId = if (GlintTtsConstants.findVoice(voiceIdRaw) != null) voiceIdRaw else GlintTtsConstants.DEFAULT_VOICE_ID

    var sleepMode = normalizeSleepMode(asString(raw["sleepTimerMode"], "off")) ?: "off"
    val sleepMinutesRaw = asInt(raw["sleepTimerMinutes"], 0)
    val sleepMinutes = if (sleepMinutesRaw > 0) sleepMinutesRaw else parseSleepMinutes(sleepMode)
    if (sleepMode != "off" && sleepMode != "end_of_chapter" && sleepMinutes <= 0) {
      sleepMode = "off"
    }

    val isChapterContinuation = when (val rawContinuation = raw["isChapterContinuation"]) {
      is Boolean -> rawContinuation
      is String -> rawContinuation.equals("true", ignoreCase = true)
      else -> false
    }
    val expectedPlaybackSessionId = asLongOrNull(raw["expectedPlaybackSessionId"])
    val expectedSourceChapterIndex = asIntOrNull(raw["expectedSourceChapterIndex"])

    return ParsedPayload(
      bookId = bookId,
      bookTitle = asString(raw["bookTitle"], ""),
      chapterIndex = asInt(raw["chapterIndex"], 0),
      chapterSlotRaw = rawSlot,
      chapterSlotText = slotText,
      chapterTitle = asString(raw["chapterTitle"], ""),
      paragraphs = paragraphs,
      startParagraphIndex = asInt(raw["startParagraphIndex"], 0),
      startUtf16Offset = asInt(raw["startUtf16Offset"], 0).coerceAtLeast(0),
      voiceId = voiceId,
      speed = normalizeSpeed(asDouble(raw["speed"], 1.0)),
      sleepTimerMode = sleepMode,
      sleepTimerMinutes = sleepMinutes,
      isChapterContinuation = isChapterContinuation,
      expectedPlaybackSessionId = expectedPlaybackSessionId,
      expectedSourceChapterIndex = expectedSourceChapterIndex
    )
  }

  private fun asLongOrNull(value: Any?): Long? {
    return when (value) {
      is Number -> value.toLong()
      is String -> value.trim().toLongOrNull()
      else -> null
    }
  }

  private fun asIntOrNull(value: Any?): Int? {
    return when (value) {
      is Number -> value.toInt()
      is String -> value.trim().toIntOrNull()
      else -> null
    }
  }

  private fun asString(value: Any?, default: String): String {
    return when (value) {
      is String -> value
      is Number -> asNumberText(value)
      else -> default
    }
  }

  private fun asInt(value: Any?, default: Int): Int {
    return when (value) {
      is Number -> value.toInt()
      is String -> value.trim().toIntOrNull() ?: default
      else -> default
    }
  }

  private fun asDouble(value: Any?, default: Double): Double {
    return when (value) {
      is Number -> value.toDouble()
      is String -> value.trim().toDoubleOrNull() ?: default
      else -> default
    }
  }

  private fun asNumberText(value: Number): String {
    val d = value.toDouble()
    return if (d.isFinite() && d == Math.rint(d) && Math.abs(d) < 9.0e15) {
      d.toLong().toString()
    } else {
      value.toString()
    }
  }

  private fun normalizeSpeed(value: Double): Double {
    return if (value.isFinite() && value >= 0.25 && value <= 4.0) value else 1.0
  }

  private fun normalizeSleepMode(value: String): String? {
    return if (value == "off" || value == "15m" || value == "30m" || value == "45m" || value == "60m" || value == "end_of_chapter") {
      value
    } else {
      null
    }
  }

  private fun parseSleepMinutes(mode: String): Int {
    return when (mode) {
      "15m" -> 15
      "30m" -> 30
      "45m" -> 45
      "60m" -> 60
      else -> 0
    }
  }

  companion object {
    private const val PREFS_NAME = "glint_tts_state"
    private const val KEY_BOOK_ID = "bookId"
    private const val KEY_CHAPTER_INDEX = "chapterIndex"
    private const val KEY_CHAPTER_SLOT = "chapterSlot"
    private const val KEY_PARAGRAPH_INDEX = "paragraphIndex"
    private const val KEY_LOCAL_CHAR_OFFSET = "localCharOffset"
    private const val KEY_UPDATED_AT_MS = "updatedAtMs"

    private const val TICK_INTERVAL_MS = 60L
    private const val PERSIST_INTERVAL_MS = 1000L
    private const val MAX_TICK_DELTA_MS = 5000L
    private const val SLEEP_FADE_MS = 3000L
    private const val CHAPTER_END_GRACE_MS = 5000L
    private const val TAIL_STALL_MS = 400L
    private const val TAIL_STALL_SLACK_MS = 1500L
    private const val PAUSE_CLOCK_RESET_MS = 50L
    private const val MAX_SENTENCE_CHARS = 60
    private const val SEED = 428

    @Volatile
    private var instance: GlintTtsPlaybackController? = null

    fun get(context: Context): GlintTtsPlaybackController {
      val existing = instance
      if (existing != null) return existing
      synchronized(this) {
        val again = instance
        if (again != null) return again
        val created = GlintTtsPlaybackController(context.applicationContext)
        instance = created
        return created
      }
    }
  }
}
