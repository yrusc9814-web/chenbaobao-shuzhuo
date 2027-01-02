package com.glint.themereveal

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RadialGradient
import android.graphics.Shader
import android.view.View
import android.view.animation.PathInterpolator
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

/**
 * 全屏揭幕 Overlay：底层绘制主题切换前的窗口快照，再以点击坐标为圆心做双向恒定羽化墨水揭幕。
 *
 * - EXPAND（浅→深，入夜）：旧浅色快照保持全屏，用 DST_OUT 从月亮按钮向外柔边漫开露出下方新夜墨；
 * - SHRINK（深→浅，回昼）：旧深色快照全屏，用 DST_IN 全屏遮罩从外向内柔边收拢露出下方新浅色；
 * - 恒定 38dp 3-stop 径向渐变柔边 + SRC_OVER 淡墨晕过渡环，onDraw 内零 Paint / 数组分配，不使用遮罩模糊滤镜。
 */
class ThemeRevealOverlayView(
  context: Context,
  private val snapshot: Bitmap
) : View(context) {

  /** 揭幕方向：EXPAND 入夜（浅→深）向外漫开；SHRINK 回昼（深→浅）向按钮收拢。 */
  enum class RevealDirection { EXPAND, SHRINK }

  private val featherPx: Float = (38f * resources.displayMetrics.density).coerceAtLeast(1f)

  private val maskPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val dstOutXfermode = PorterDuffXfermode(PorterDuff.Mode.DST_OUT)
  private val dstInXfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN)
  private val maskColors = IntArray(3)
  private val maskStops = FloatArray(3)

  // 淡墨晕环（深松语义色 #08241B），默认 SRC_OVER。
  private val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val ringColors = IntArray(3)
  private val ringStops = FloatArray(3)

  private var lastMaskRadius = -1f
  private var lastRingRadius = -1f
  private var lastRingPeakAlpha = -1
  private var lastShaderDirection: RevealDirection? = null

  private var originX = 0f
  private var originY = 0f
  private var currentRadius = 0f
  private var totalRadius = 0f
  private var direction = RevealDirection.EXPAND
  // 挂载后仅在 startReveal 真正启动 ValueAnimator 时置 true；此前一律只画满屏快照，杜绝新主题提前闪露。
  private var revealStarted = false
  private var animator: ValueAnimator? = null
  private var onEndCallback: ((Boolean) -> Unit)? = null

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
    if (!revealStarted) {
      canvas.drawBitmap(snapshot, 0f, 0f, null)
      return
    }
    // SHRINK 尾帧：旧深色快照已收拢殆尽，直接露出下方新浅色界面，禁止再画快照与晕环造成反闪。
    if (direction == RevealDirection.SHRINK && currentRadius <= 0f) {
      return
    }
    canvas.drawBitmap(snapshot, 0f, 0f, null)

    if (currentRadius > 0f) {
      updateMaskShader(currentRadius)
      if (direction == RevealDirection.SHRINK) {
        // 必须全屏 drawRect 配合 DST_IN：圆外旧快照才能被渐变尾部的 alpha=0 彻底擦除。
        maskPaint.xfermode = dstInXfermode
        canvas.drawRect(0f, 0f, revealWidthPx(), revealHeightPx(), maskPaint)
      } else {
        maskPaint.xfermode = dstOutXfermode
        canvas.drawCircle(originX, originY, max(currentRadius, 1f), maskPaint)
      }
    }

    drawInkRing(canvas)
  }

  /** 重建 3-stop 恒定柔边遮罩着色器：仅半径变化 >= 0.5px 或方向切换时重建。 */
  private fun updateMaskShader(r: Float) {
    if (abs(r - lastMaskRadius) < 0.5f && lastShaderDirection == direction) {
      return
    }
    val safeR = max(r, 1f)
    if (r < featherPx) {
      // 起止柔化过渡段：圆心区域 alpha 随半径增长到满，避免 r -> 0 退化矩阵与硬切。
      val centerAlpha = ((r / featherPx).coerceIn(0f, 1f) * 255f).toInt()
      maskColors[0] = Color.argb(centerAlpha, 0, 0, 0)
      maskColors[1] = Color.argb(centerAlpha / 2, 0, 0, 0)
      maskColors[2] = 0x00000000
      maskStops[0] = 0f
      maskStops[1] = 0.5f
      maskStops[2] = 1f
    } else {
      // 恒定 featherPx 柔边推进段：内圆实心，柔边向外线性衰减到 0。
      val innerR = (r - featherPx).coerceAtLeast(0f)
      val innerStop = (innerR / safeR).coerceIn(0f, 0.999f)
      val midStop = ((innerStop + 1f) * 0.5f).coerceIn(innerStop, 1f)
      maskColors[0] = 0xFF000000.toInt()
      maskColors[1] = 0x80000000.toInt()
      maskColors[2] = 0x00000000
      maskStops[0] = innerStop
      maskStops[1] = midStop
      maskStops[2] = 1f
    }
    maskPaint.shader = RadialGradient(
      originX,
      originY,
      safeR,
      maskColors,
      maskStops,
      Shader.TileMode.CLAMP
    )
    lastMaskRadius = r
    lastShaderDirection = direction
  }

  /** 叠加 SRC_OVER 淡墨晕过渡环（深松 #08241B，峰值 alpha <= 0.22，首尾渐入渐出）。 */
  private fun drawInkRing(canvas: Canvas) {
    if (currentRadius <= 0.5f || totalRadius <= 0f) {
      return
    }
    val progress = (currentRadius / totalRadius).coerceIn(0f, 1f)
    val envelope = (min(progress, 1f - progress) / 0.16f).coerceIn(0f, 1f)
    val peakAlpha = (0.18f * envelope * 255f).toInt()
    if (peakAlpha <= 0) {
      return
    }
    val ringOuter = max(currentRadius + featherPx * 0.25f, 1f)
    val ringInner = (currentRadius - featherPx).coerceAtLeast(0f)
    val innerStop = (ringInner / ringOuter).coerceIn(0f, 0.999f)
    val midStop = ((innerStop + 1f) * 0.5f).coerceIn(innerStop, 1f)
    ringColors[0] = 0x0008241B
    ringColors[1] = Color.argb(peakAlpha, 0x08, 0x24, 0x1B)
    ringColors[2] = 0x0008241B
    ringStops[0] = innerStop
    ringStops[1] = midStop
    ringStops[2] = 1f
    if (
      ringPaint.shader == null ||
      abs(currentRadius - lastRingRadius) >= 0.5f ||
      peakAlpha != lastRingPeakAlpha
    ) {
      ringPaint.shader = RadialGradient(
        originX,
        originY,
        ringOuter,
        ringColors,
        ringStops,
        Shader.TileMode.CLAMP
      )
      lastRingRadius = currentRadius
      lastRingPeakAlpha = peakAlpha
    }
    canvas.drawCircle(originX, originY, ringOuter, ringPaint)
  }

  /**
   * 从 (originX, originY) 开始播放双向揭幕动画；动画结束或被取消时只回调一次 onEnd。
   * completed 为 true 表示自然播完，false 表示中途被取消。
   */
  fun startReveal(
    originX: Float,
    originY: Float,
    durationMs: Int,
    direction: RevealDirection,
    onEnd: (completed: Boolean) -> Unit
  ) {
    // 同一 overlay 重复发起时静默取消旧动画，避免旧回调把新的揭幕过程一并拆掉。
    cancelAnimationSilently()

    this.originX = originX
    this.originY = originY
    this.direction = direction

    val widthPx = revealWidthPx()
    val heightPx = revealHeightPx()
    val maxRadius = maxOf(
      hypot(originX.toDouble(), originY.toDouble()),
      hypot((widthPx - originX).toDouble(), originY.toDouble()),
      hypot(originX.toDouble(), (heightPx - originY).toDouble()),
      hypot((widthPx - originX).toDouble(), (heightPx - originY).toDouble())
    ).toFloat()
    // 总行程跑满 maxRadius + featherPx：结束时内圆刚好覆盖最远四角，消除四角尾帧跳变。
    val totalSpan = maxRadius + featherPx
    this.totalRadius = totalSpan
    lastMaskRadius = -1f
    lastRingRadius = -1f
    lastRingPeakAlpha = -1
    lastShaderDirection = null

    val isShrink = direction == RevealDirection.SHRINK
    currentRadius = if (isShrink) totalSpan else 0f

    onEndCallback = onEnd

    val revealAnimator = if (isShrink) {
      ValueAnimator.ofFloat(totalSpan, 0f)
    } else {
      ValueAnimator.ofFloat(0f, totalSpan)
    }
    revealAnimator.duration = durationMs.coerceAtLeast(1).toLong()
    revealAnimator.interpolator = PathInterpolator(0.22f, 1f, 0.36f, 1f)

    var endNotified = false
    var wasCancelled = false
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
      callback?.invoke(!wasCancelled)
    }

    revealAnimator.addUpdateListener { valueAnimator ->
      currentRadius = (valueAnimator.animatedValue as? Float) ?: currentRadius
      invalidate()
    }
    revealAnimator.addListener(object : AnimatorListenerAdapter() {
      override fun onAnimationCancel(animation: Animator) {
        wasCancelled = true
        notifyEndOnce()
      }

      override fun onAnimationEnd(animation: Animator) {
        notifyEndOnce()
      }
    })

    animator = revealAnimator
    revealStarted = true
    invalidate()
    revealAnimator.start()
  }

  /** 揭幕可用宽度：优先用已 layout 的 View 宽度，尚未 layout 时回退快照宽度。 */
  fun revealWidthPx(): Float = (width.takeIf { it > 0 } ?: snapshot.width).toFloat()

  /** 揭幕可用高度：优先用已 layout 的 View 高度，尚未 layout 时回退快照高度。 */
  fun revealHeightPx(): Float = (height.takeIf { it > 0 } ?: snapshot.height).toFloat()

  /**
   * 取消动画并回收快照，可重复调用。显式清空预分配着色器缓存与状态字段。
   */
  fun release() {
    val active = animator
    animator = null
    active?.cancel()
    onEndCallback = null
    maskPaint.shader = null
    ringPaint.shader = null
    lastMaskRadius = -1f
    lastRingRadius = -1f
    lastRingPeakAlpha = -1
    lastShaderDirection = null
    revealStarted = false
    totalRadius = 0f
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
