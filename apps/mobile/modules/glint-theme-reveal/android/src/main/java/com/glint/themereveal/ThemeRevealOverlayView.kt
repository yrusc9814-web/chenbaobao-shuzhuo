package com.glint.themereveal

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.view.View
import android.view.animation.PathInterpolator
import kotlin.math.hypot

/**
 * 全屏揭幕 Overlay：底层绘制主题切换前的窗口快照，再以点击坐标为圆心用 DST_OUT 挖出透明圆孔，
 * 逐步露出下方已经切换完成的界面。
 */
class ThemeRevealOverlayView(
  context: Context,
  private val snapshot: Bitmap
) : View(context) {

  private val clearPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
    xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_OUT)
  }

  private var originX = 0f
  private var originY = 0f
  private var currentRadius = 0f
  private var animator: ValueAnimator? = null
  private var onEndCallback: (() -> Unit)? = null

  init {
    isClickable = false
    isFocusable = false
    isFocusableInTouchMode = false
    setLayerType(View.LAYER_TYPE_HARDWARE, null)
  }

  override fun onDraw(canvas: Canvas) {
    if (snapshot.isRecycled) {
      return
    }
    canvas.drawBitmap(snapshot, 0f, 0f, null)
    if (currentRadius > 0f) {
      canvas.drawCircle(originX, originY, currentRadius, clearPaint)
    }
  }

  /**
   * 从 (originX, originY) 开始播放揭幕动画；动画结束或被取消时只回调一次 onEnd。
   */
  fun startReveal(originX: Float, originY: Float, durationMs: Int, onEnd: () -> Unit) {
    // 同一 overlay 重复发起时静默取消旧动画，避免旧回调把新的揭幕过程一并拆掉。
    cancelAnimationSilently()

    this.originX = originX
    this.originY = originY
    currentRadius = 0f

    val widthPx = revealWidthPx()
    val heightPx = revealHeightPx()
    val maxRadius = maxOf(
      hypot(originX.toDouble(), originY.toDouble()),
      hypot((widthPx - originX).toDouble(), originY.toDouble()),
      hypot(originX.toDouble(), (heightPx - originY).toDouble()),
      hypot((widthPx - originX).toDouble(), (heightPx - originY).toDouble())
    ).toFloat()

    onEndCallback = onEnd

    val revealAnimator = ValueAnimator.ofFloat(0f, maxRadius)
    revealAnimator.duration = durationMs.coerceAtLeast(1).toLong()
    revealAnimator.interpolator = PathInterpolator(0.22f, 1f, 0.36f, 1f)

    var endNotified = false
    fun notifyEndOnce() {
      if (endNotified) {
        return
      }
      endNotified = true
      if (animator === revealAnimator) {
        animator = null
      }
      val callback = onEndCallback
      onEndCallback = null
      callback?.invoke()
    }

    revealAnimator.addUpdateListener { valueAnimator ->
      currentRadius = (valueAnimator.animatedValue as? Float) ?: currentRadius
      invalidate()
    }
    revealAnimator.addListener(object : AnimatorListenerAdapter() {
      override fun onAnimationCancel(animation: Animator) {
        notifyEndOnce()
      }

      override fun onAnimationEnd(animation: Animator) {
        notifyEndOnce()
      }
    })

    animator = revealAnimator
    revealAnimator.start()
  }

  /** 揭幕可用宽度：优先用已 layout 的 View 宽度，尚未 layout 时回退快照宽度。 */
  fun revealWidthPx(): Float = (width.takeIf { it > 0 } ?: snapshot.width).toFloat()

  /** 揭幕可用高度：优先用已 layout 的 View 高度，尚未 layout 时回退快照高度。 */
  fun revealHeightPx(): Float = (height.takeIf { it > 0 } ?: snapshot.height).toFloat()

  /**
   * 取消动画并回收快照，可重复调用。取消动画会同步触发 onEnd 回调，让模块侧挂起的 Promise 落定；
   * 回调内部再次 detachOverlay() 时模块侧已把 overlay 字段置空，因此重入安全。
   */
  fun release() {
    val active = animator
    animator = null
    active?.cancel()
    onEndCallback = null
    if (!snapshot.isRecycled) {
      snapshot.recycle()
    }
  }

  private fun cancelAnimationSilently() {
    onEndCallback = null
    val active = animator
    animator = null
    active?.cancel()
  }
}
