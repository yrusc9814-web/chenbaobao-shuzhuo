package com.glint.tts

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock

/**
 * 离线听书前台播放服务。
 *
 * - 通知渠道 `glint_tts_playback`（IMPORTANCE_LOW）+ `MediaSession` 播控（上一句 / 播放暂停 / 下一句 / 退出听书）；
 * - 播放时持有 `PARTIAL_WAKE_LOCK`（10 分钟安全超时，播放中定期续期），暂停/停止/销毁立即释放；
 * - 通过 [GlintTtsPlaybackController.PlaybackEventListener] 同步状态：STOPPED/IDLE 时自动退前台并 stopSelf。
 */
class GlintTtsPlaybackService : Service(), GlintTtsPlaybackController.PlaybackEventListener {

  companion object {
    const val ACTION_START = "com.glint.tts.action.START"
    const val ACTION_PAUSE = "com.glint.tts.action.PAUSE"
    const val ACTION_RESUME = "com.glint.tts.action.RESUME"
    const val ACTION_STOP = "com.glint.tts.action.STOP"
    const val ACTION_NEXT = "com.glint.tts.action.NEXT"
    const val ACTION_PREV = "com.glint.tts.action.PREV"
    const val ACTION_EXIT = "com.glint.tts.action.EXIT"
    const val EXTRA_GENERATION = "com.glint.tts.extra.GENERATION"
    const val CHANNEL_ID = "glint_tts_playback"
    const val NOTIFICATION_ID = 42801

    private const val WAKE_LOCK_TIMEOUT_MS = 10 * 60 * 1000L
    private const val WAKE_LOCK_REFRESH_INTERVAL_MS = 60 * 1000L
    private const val MEDIA_SESSION_UPDATE_INTERVAL_MS = 500L

    private const val REQUEST_OPEN = 100
    private const val REQUEST_PREV = 101
    private const val REQUEST_TOGGLE = 102
    private const val REQUEST_NEXT = 103
    private const val REQUEST_EXIT = 104
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private lateinit var controller: GlintTtsPlaybackController
  private var mediaSession: MediaSession? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var foregroundStarted = false
  private var lastMediaUpdateMs = 0L
  private var lastWakeRefreshMs = 0L

  override fun onCreate() {
    super.onCreate()
    controller = GlintTtsPlaybackController.get(this)
    createNotificationChannel()
    createMediaSession()
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
    wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "GlintTts:Playback")?.apply {
      setReferenceCounted(false)
    }
    controller.addEventListener(this)
    // 立即进入前台（满足 startForegroundService 的 5 秒规则）。
    // 失败时仅保留 foregroundStarted = false：不回调 controller（onCreate 尚无所属启动代际），
    // 也不无条件自我停止服务，把失败归属留给紧随其后携带 EXTRA_GENERATION 的 onStartCommand。
    if (tryEnterForeground()) {
      updateMediaSession(force = true)
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val expectedGen = intent?.getIntExtra(EXTRA_GENERATION, -1) ?: -1
    if (intent?.action == ACTION_START) {
      val currentState = controller.getPlaybackSnapshot()["state"] as? String
      if (currentState == "stopped" || currentState == "idle" || currentState == "error") {
        // 控制器已处于终态：立即回收，绝不在错误/停止后继续挂前台通知。
        stopIfInactive(startId)
        return START_NOT_STICKY
      }
    }
    // 前台进入失败：绝不再执行后续 action 分支（否则会误把尚未真正前台化的服务当成功启动）。
    // 只有携带真实代际（>= 0）才回报控制器失败；按 startId 停止，避免误杀刚到达的更新启动命令。
    if (!tryEnterForeground()) {
      if (expectedGen >= 0) {
        controller.onForegroundServiceStartFailed(expectedGen)
      }
      try {
        stopSelf(startId)
      } catch (_: Throwable) {
      }
      return START_NOT_STICKY
    }
    when (intent?.action) {
      ACTION_START -> {
        updateMediaSession(force = true)
        updateNotification()
        syncWakeLockWithState()
      }
      ACTION_PAUSE -> {
        if (!controller.pause()) stopIfInactive()
        updateNotification()
      }
      ACTION_RESUME -> {
        if (!controller.resume()) stopIfInactive()
        updateNotification()
      }
      ACTION_NEXT -> {
        if (!controller.nextSentence()) stopIfInactive()
      }
      ACTION_PREV -> {
        if (!controller.prevSentence()) stopIfInactive()
      }
      ACTION_STOP, ACTION_EXIT -> {
        controller.stop()
        shutdownService()
      }
      else -> {
        updateNotification()
      }
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    controller.removeEventListener(this)
    releaseWakeLock()
    try {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } catch (_: Throwable) {
    }
    foregroundStarted = false
    try {
      mediaSession?.setCallback(null)
      mediaSession?.release()
    } catch (_: Throwable) {
    }
    mediaSession = null
    mainHandler.removeCallbacksAndMessages(null)
    super.onDestroy()
  }

  // ---------------------------------------------------------------------------
  // 通知 / 前台
  // ---------------------------------------------------------------------------

  private fun createNotificationChannel() {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "离线听书播控",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "离线朗读后台播放控制"
      setShowBadge(false)
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
    }
    nm.createNotificationChannel(channel)
  }

  /**
   * 尝试进入前台：通知构建也纳入保护；API 29+ 先带媒体播放类型尝试 `startForeground`，
   * 失败再降级无类型重试一次。两次均失败时只置 `foregroundStarted = false` 返回 false，
   * 不回调控制器、不调用 `stopSelf()`（失败归属由带代际的调用方决定）。
   */
  private fun tryEnterForeground(): Boolean {
    val notification: Notification = try {
      buildNotification()
    } catch (_: Throwable) {
      foregroundStarted = false
      return false
    }
    val started = try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      true
    } catch (_: Throwable) {
      try {
        startForeground(NOTIFICATION_ID, notification)
        true
      } catch (_: Throwable) {
        false
      }
    }
    foregroundStarted = started
    return started
  }

  private fun updateNotification() {
    if (!foregroundStarted) return
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      nm.notify(NOTIFICATION_ID, buildNotification())
    } catch (_: Throwable) {
    }
  }

  private fun actionPendingIntent(action: String, requestCode: Int): PendingIntent {
    val intent = Intent(this, GlintTtsPlaybackService::class.java).setAction(action)
    return PendingIntent.getService(
      this,
      requestCode,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
  }

  private fun buildNotification(): Notification {
    val snap = controller.getPlaybackSnapshot()
    val bookTitle = (snap["bookTitle"] as? String)?.takeIf { it.isNotBlank() } ?: "离线听书"
    val chapterTitle = (snap["chapterTitle"] as? String)?.takeIf { it.isNotBlank() } ?: ""
    val playing = snap["state"] == "playing"

    val prevAction = Notification.Action.Builder(
      Icon.createWithResource(this, android.R.drawable.ic_media_previous),
      "上一句",
      actionPendingIntent(ACTION_PREV, REQUEST_PREV)
    ).build()
    val toggleAction = Notification.Action.Builder(
      Icon.createWithResource(
        this,
        if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
      ),
      if (playing) "暂停" else "播放",
      actionPendingIntent(if (playing) ACTION_PAUSE else ACTION_RESUME, REQUEST_TOGGLE)
    ).build()
    val nextAction = Notification.Action.Builder(
      Icon.createWithResource(this, android.R.drawable.ic_media_next),
      "下一句",
      actionPendingIntent(ACTION_NEXT, REQUEST_NEXT)
    ).build()
    val exitAction = Notification.Action.Builder(
      Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
      "退出听书",
      actionPendingIntent(ACTION_EXIT, REQUEST_EXIT)
    ).build()

    val style = Notification.MediaStyle().setShowActionsInCompactView(0, 1, 2)
    mediaSession?.sessionToken?.let { token -> style.setMediaSession(token) }

    val builder = Notification.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle(bookTitle)
      .setContentText(chapterTitle)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .addAction(prevAction)
      .addAction(toggleAction)
      .addAction(nextAction)
      .addAction(exitAction)
      .setStyle(style)

    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    if (launchIntent != null) {
      builder.setContentIntent(
        PendingIntent.getActivity(
          this,
          REQUEST_OPEN,
          launchIntent,
          PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
      )
    }
    return builder.build()
  }

  // ---------------------------------------------------------------------------
  // MediaSession
  // ---------------------------------------------------------------------------

  private fun createMediaSession() {
    val session = MediaSession(this, "GlintTtsSession")
    val callback = object : MediaSession.Callback() {
      override fun onPlay() {
        controller.resume()
        mainHandler.post { syncServiceWithController() }
      }

      override fun onPause() {
        controller.pause()
        mainHandler.post { syncServiceWithController() }
      }

      override fun onSkipToNext() {
        controller.nextSentence()
      }

      override fun onSkipToPrevious() {
        controller.prevSentence()
      }

      override fun onStop() {
        controller.stop()
      }
    }
    session.setCallback(callback)
    session.isActive = true
    mediaSession = session
  }

  private fun syncServiceWithController() {
    updateMediaSession(force = true)
    updateNotification()
    syncWakeLockWithState()
  }

  private fun updateMediaSession(force: Boolean = false) {
    val session = mediaSession ?: return
    val now = SystemClock.elapsedRealtime()
    if (!force && now - lastMediaUpdateMs < MEDIA_SESSION_UPDATE_INTERVAL_MS) return
    lastMediaUpdateMs = now
    try {
      val snap = controller.getPlaybackSnapshot()
      val bookTitle = (snap["bookTitle"] as? String) ?: ""
      val chapterTitle = (snap["chapterTitle"] as? String) ?: ""
      session.setMetadata(
        MediaMetadata.Builder()
          .putString(MediaMetadata.METADATA_KEY_TITLE, bookTitle)
          .putString(MediaMetadata.METADATA_KEY_ARTIST, chapterTitle)
          .putString(MediaMetadata.METADATA_KEY_ALBUM, chapterTitle)
          .build()
      )
      val state = snap["state"] as? String ?: "idle"
      val pbState = when (state) {
        "playing" -> PlaybackState.STATE_PLAYING
        "paused" -> PlaybackState.STATE_PAUSED
        "loading" -> PlaybackState.STATE_BUFFERING
        "error" -> PlaybackState.STATE_ERROR
        else -> PlaybackState.STATE_STOPPED
      }
      val positionMs = (snap["positionMs"] as? Number)?.toLong() ?: 0L
      val actions = PlaybackState.ACTION_PLAY or
        PlaybackState.ACTION_PAUSE or
        PlaybackState.ACTION_PLAY_PAUSE or
        PlaybackState.ACTION_SKIP_TO_NEXT or
        PlaybackState.ACTION_SKIP_TO_PREVIOUS or
        PlaybackState.ACTION_STOP
      session.setPlaybackState(
        PlaybackState.Builder()
          .setActions(actions)
          .setState(pbState, positionMs, if (state == "playing") 1f else 0f)
          .build()
      )
    } catch (_: Throwable) {
    }
  }

  // ---------------------------------------------------------------------------
  // WakeLock
  // ---------------------------------------------------------------------------

  private fun acquireWakeLock() {
    val lock = wakeLock ?: return
    try {
      if (lock.isHeld) lock.release()
      lock.acquire(WAKE_LOCK_TIMEOUT_MS)
    } catch (_: Throwable) {
    }
  }

  private fun releaseWakeLock() {
    val lock = wakeLock ?: return
    try {
      if (lock.isHeld) lock.release()
    } catch (_: Throwable) {
    }
  }

  private fun syncWakeLockWithState() {
    val state = controller.getPlaybackSnapshot()["state"] as? String
    if (state == "playing") acquireWakeLock() else releaseWakeLock()
  }

  // ---------------------------------------------------------------------------
  // Controller 回调
  // ---------------------------------------------------------------------------

  override fun onStateChanged(body: Map<String, Any?>) {
    val state = body["state"] as? String ?: return
    mainHandler.post {
      when (state) {
        "stopped", "idle", "error" -> {
          val current = controller.getPlaybackSnapshot()["state"] as? String
          if (current == "stopped" || current == "idle" || current == "error") {
            updateMediaSession(force = true)
            releaseWakeLock()
            shutdownService()
          } else {
            // 事件排队期间已开始新的播放会话：不要误杀服务
            syncServiceWithController()
          }
        }
        "playing" -> {
          updateMediaSession(force = true)
          acquireWakeLock()
          updateNotification()
        }
        else -> {
          updateMediaSession(force = true)
          releaseWakeLock()
          updateNotification()
        }
      }
    }
  }

  override fun onProgress(body: Map<String, Any?>) {
    mainHandler.post {
      updateMediaSession(force = false)
      if (body["playing"] == true) {
        val now = SystemClock.elapsedRealtime()
        if (now - lastWakeRefreshMs >= WAKE_LOCK_REFRESH_INTERVAL_MS) {
          lastWakeRefreshMs = now
          acquireWakeLock()
        }
      }
    }
  }

  override fun onChapterCompleted(body: Map<String, Any?>) {}

  override fun onSleepTimerFinished(body: Map<String, Any?>) {}

  override fun onError(body: Map<String, Any?>) {}

  private fun stopIfInactive(startId: Int? = null) {
    val state = controller.getPlaybackSnapshot()["state"] as? String
    if (state != "playing" && state != "paused" && state != "loading") {
      // 携带 startId 时只按该启动号停止，绝不误杀刚到达的更新启动命令。
      shutdownService(startId)
    }
  }

  private fun shutdownService(startId: Int? = null) {
    releaseWakeLock()
    try {
      controller.dropAudioFocus()
    } catch (_: Throwable) {
    }
    try {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } catch (_: Throwable) {
    }
    foregroundStarted = false
    try {
      if (startId != null) {
        stopSelf(startId)
      } else {
        stopSelf()
      }
    } catch (_: Throwable) {
    }
  }
}
