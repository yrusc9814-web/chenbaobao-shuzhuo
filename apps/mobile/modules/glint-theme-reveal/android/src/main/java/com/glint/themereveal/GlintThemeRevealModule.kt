package com.glint.themereveal

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import android.view.ViewGroup
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 主题切换揭幕原生模块（仅 Android）。
 *
 * 流程：captureCurrentWindow 抓取当前窗口快照并挂载全屏 Overlay -> JS 切换主题 ->
 * startReveal 以点击坐标为中心做圆形挖孔动画 -> 动画结束 / 取消 / 退后台 / Activity 销毁时卸载并回收 Bitmap。
 */
class GlintThemeRevealModule : Module() {

  private val mainHandler = Handler(Looper.getMainLooper())

  // 以下字段仅在主线程读写。
  private var overlay: ThemeRevealOverlayView? = null
  private var overlayParent: ViewGroup? = null
  // 抓图代际：仅主线程读写；detachOverlay 与每次 captureWindowOnMain 开始均递增，用于作废晚到的 PixelCopy 回调。
  private var captureGeneration = 0L

  override fun definition() = ModuleDefinition {
    Name("GlintThemeReveal")

    AsyncFunction("captureCurrentWindow") { promise: Promise ->
      runOnMain {
        captureWindowOnMain(promise)
      }
    }

    AsyncFunction("startReveal") { originXDp: Double, originYDp: Double, durationMs: Int, promise: Promise ->
      runOnMain {
        startRevealOnMain(originXDp, originYDp, durationMs, promise)
      }
    }

    Function("cancelReveal") {
      runOnMain { detachOverlay() }
    }

    OnActivityEntersBackground {
      runOnMain { detachOverlay() }
    }

    OnActivityDestroys {
      runOnMain { detachOverlay() }
    }
  }

  private fun runOnMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      block()
    } else {
      mainHandler.post { block() }
    }
  }

  /**
   * 主线程卸载当前 Overlay 并释放快照，可重复调用。
   * 字段先置空再移除视图，保证 release() 同步触发的 onEnd 回调重入时直接返回。
   */
  private fun detachOverlay() {
    captureGeneration += 1
    val view = overlay
    val parent = overlayParent
    overlay = null
    overlayParent = null
    if (view == null) {
      return
    }
    val host = parent ?: (view.parent as? ViewGroup)
    host?.removeView(view)
    view.release()
  }

  private fun captureWindowOnMain(promise: Promise) {
    val gen = ++captureGeneration
    val activity = appContext.currentActivity ?: run {
      promise.resolve(false)
      return
    }
    val window = activity.window ?: run {
      promise.resolve(false)
      return
    }
    val decor = (window.decorView as? ViewGroup) ?: run {
      promise.resolve(false)
      return
    }
    val width = decor.width
    val height = decor.height
    if (overlay != null || width <= 0 || height <= 0) {
      promise.resolve(false)
      return
    }

    val pixelCopyBitmap = try {
      Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    } catch (e: Throwable) {
      promise.resolve(false)
      return
    }

    // 并发守卫：PixelCopy 回调与 60ms 超时兜底只能有一方落定。
    val settled = AtomicBoolean(false)

    fun finishWithSnapshot(snapshotBitmap: Bitmap) {
      // 抓取期间已 detach / 开始新一轮抓图 / Activity 已销毁 / 已有别的 Overlay 挂上时放弃本次结果，避免泄漏 Bitmap。
      if (gen != captureGeneration || activity.isFinishing || activity.isDestroyed || overlay != null) {
        recycleBitmap(snapshotBitmap)
        promise.resolve(false)
        return
      }
      val overlayView = try {
        ThemeRevealOverlayView(activity, snapshotBitmap)
      } catch (e: Throwable) {
        recycleBitmap(snapshotBitmap)
        promise.resolve(false)
        return
      }
      try {
        decor.addView(overlayView, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
      } catch (e: Throwable) {
        recycleBitmap(snapshotBitmap)
        promise.resolve(false)
        return
      }
      overlay = overlayView
      overlayParent = decor
      promise.resolve(true)
    }

    fun fallbackToDraw() {
      // 兜底快照单独分配，绝不触碰 PixelCopy 的像素拷贝缓冲，避免晚到回调回收正在使用的 Bitmap。
      val fallbackBitmap = try {
        Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
      } catch (e: Throwable) {
        promise.resolve(false)
        return
      }
      try {
        decor.draw(Canvas(fallbackBitmap))
      } catch (e: Throwable) {
        recycleBitmap(fallbackBitmap)
        promise.resolve(false)
        return
      }
      finishWithSnapshot(fallbackBitmap)
    }

    val timeoutRunnable = Runnable {
      if (settled.compareAndSet(false, true)) {
        fallbackToDraw()
      }
    }

    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      if (settled.compareAndSet(false, true)) {
        recycleBitmap(pixelCopyBitmap)
        fallbackToDraw()
      }
      return
    }

    val listener = PixelCopy.OnPixelCopyFinishedListener { copyResult ->
      mainHandler.removeCallbacks(timeoutRunnable)
      if (settled.compareAndSet(false, true)) {
        if (copyResult == PixelCopy.SUCCESS) {
          finishWithSnapshot(pixelCopyBitmap)
        } else {
          recycleBitmap(pixelCopyBitmap)
          fallbackToDraw()
        }
      } else {
        // 超时或同步异常已落定：此刻 PixelCopy 已彻底结束，安全回收像素拷贝缓冲。
        recycleBitmap(pixelCopyBitmap)
      }
    }

    mainHandler.postDelayed(timeoutRunnable, 60L)
    try {
      PixelCopy.request(window, pixelCopyBitmap, listener, mainHandler)
    } catch (e: Throwable) {
      mainHandler.removeCallbacks(timeoutRunnable)
      if (settled.compareAndSet(false, true)) {
        recycleBitmap(pixelCopyBitmap)
        fallbackToDraw()
      } else {
        recycleBitmap(pixelCopyBitmap)
      }
    }
  }

  private fun startRevealOnMain(originXDp: Double, originYDp: Double, durationMs: Int, promise: Promise) {
    val current = overlay
    if (current == null) {
      detachOverlay()
      promise.resolve(false)
      return
    }
    val widthPx = current.revealWidthPx()
    val heightPx = current.revealHeightPx()
    if (widthPx <= 0f || heightPx <= 0f) {
      detachOverlay()
      promise.resolve(false)
      return
    }
    val rawDensity = appContext.reactContext?.resources?.displayMetrics?.density ?: 1f
    val density = if (rawDensity.isFinite() && rawDensity > 0f) rawDensity else 1f

    val rawX = originXDp * density
    val rawY = originYDp * density
    val centerX = widthPx / 2f
    val centerY = heightPx / 2f
    val x = if (originXDp.isFinite() && originXDp >= 0.0 && rawX.isFinite()) {
      rawX.toFloat().coerceIn(0f, widthPx)
    } else {
      centerX
    }
    val y = if (originYDp.isFinite() && originYDp >= 0.0 && rawY.isFinite()) {
      rawY.toFloat().coerceIn(0f, heightPx)
    } else {
      centerY
    }

    val duration = if (durationMs <= 0) 350 else durationMs.coerceAtMost(2000)

    current.startReveal(x, y, duration) {
      runOnMain {
        detachOverlay()
        promise.resolve(true)
      }
    }
  }

  private fun recycleBitmap(bitmap: Bitmap) {
    if (!bitmap.isRecycled) {
      bitmap.recycle()
    }
  }
}
