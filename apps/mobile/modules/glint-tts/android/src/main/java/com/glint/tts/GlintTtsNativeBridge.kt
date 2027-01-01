package com.glint.tts

import org.json.JSONArray
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** 句子内逐词时间片（偏移相对句子文本的 UTF-16 code unit）。 */
data class TtsTiming(
  val utf16Start: Int,
  val utf16End: Int,
  val startMs: Int,
  val endMs: Int,
  val text: String
)

/** 一次句子合成请求的解析结果。 */
data class SynthPacketResult(
  val status: Int,
  val sampleRate: Int,
  val durationMs: Int,
  val pcm16: ShortArray,
  val timings: List<TtsTiming>,
  val errorMessage: String?
) {
  val isOk: Boolean get() = status == GlintTtsConstants.STATUS_OK
  val isEmptySentence: Boolean get() = status == GlintTtsConstants.STATUS_EMPTY_SENTENCE

  companion object {
    /** 构造失败结果；OK 状态码会被强制转换为 1，保证失败结果永远不会被当作成功。 */
    fun failure(status: Int, message: String): SynthPacketResult =
      SynthPacketResult(
        status = if (status == GlintTtsConstants.STATUS_OK) 1 else status,
        sampleRate = GlintTtsConstants.SAMPLE_RATE,
        durationMs = 0,
        pcm16 = ShortArray(0),
        timings = emptyList(),
        errorMessage = message
      )
  }
}

/**
 * Rust JNI 桥（`libglint_tts.so`）。
 *
 * JNI 符号只依赖类名 + 方法名：`Java_com_glint_tts_GlintTtsNativeBridge_<方法名>`。
 * 因此这里必须保持 `object`（不是 companion object + @JvmStatic）。
 * 无 `.so` 时 [isNativeAvailable] 为 false，所有调用方必须据此优雅降级，绝不崩溃。
 */
object GlintTtsNativeBridge {
  private const val HEADER_BYTES = 20

  @Volatile
  var isNativeAvailable: Boolean = false
    private set

  init {
    try {
      System.loadLibrary("glint_tts")
      isNativeAvailable = true
    } catch (t: Throwable) {
      isNativeAvailable = false
    }
  }

  external fun nativeCreateFromBytes(ttsBytes: ByteArray, yomiBytes: ByteArray?): Long
  external fun nativeCreateFromPaths(ttsPath: String, yomiPath: String?): Long
  external fun nativeDestroy(handle: Long)
  external fun nativeSampleRate(handle: Long): Int
  external fun nativeSplitSentences(text: String, maxChars: Int): String
  external fun nativeSynthesizeSentence(
    handle: Long,
    sentence: String,
    voice: String?,
    speed: Float,
    seed: Int
  ): ByteArray
  external fun nativeLastError(): String

  /**
   * 解析扁平二进制合成结果（Little-Endian）：
   * Header 20 字节：status(i32) / sampleRate(i32) / durationMs(i32) / pcmByteLen(i32) / metaByteLen(i32)
   * Payload：pcm16 LE 字节（pcmByteLen） + meta UTF-8（metaByteLen）。
   * 成功时 meta 为 timings JSON 数组；非 0 状态时 meta 为中文错误消息。
   *
   * 长度不足 / 格式非法时返回 status != 0 的失败结果，绝不抛越界异常。
   */
  fun parseSynthesisPacket(packet: ByteArray): SynthPacketResult {
    if (packet.size < HEADER_BYTES) {
      return SynthPacketResult.failure(2, "合成数据包不完整")
    }
    val header = ByteBuffer.wrap(packet, 0, HEADER_BYTES).order(ByteOrder.LITTLE_ENDIAN)
    val status = header.getInt(0)
    val sampleRate = header.getInt(4)
    val durationMs = header.getInt(8)
    val pcmByteLen = header.getInt(12)
    val metaByteLen = header.getInt(16)

    val pcmOffset = HEADER_BYTES.toLong()
    val metaOffset = pcmOffset + pcmByteLen.toLong()
    val totalLen = metaOffset + metaByteLen.toLong()

    if (status == GlintTtsConstants.STATUS_OK) {
      if (sampleRate <= 0 || durationMs < 0 || pcmByteLen < 0 || metaByteLen < 0 || pcmByteLen % 2 != 0) {
        return SynthPacketResult.failure(2, "合成数据包头部非法")
      }
      if (totalLen > packet.size.toLong()) {
        return SynthPacketResult.failure(2, "合成数据包长度不足")
      }
      val pcm16 = ShortArray(pcmByteLen / 2)
      if (pcm16.isNotEmpty()) {
        val pcmBuf = ByteBuffer.wrap(packet, HEADER_BYTES, pcmByteLen).order(ByteOrder.LITTLE_ENDIAN)
        pcmBuf.asShortBuffer().get(pcm16)
      }
      val meta = readUtf8(packet, metaOffset, metaByteLen)
      val timings = parseTimings(meta)
      return SynthPacketResult(
        status = status,
        sampleRate = sampleRate,
        durationMs = durationMs,
        pcm16 = pcm16,
        timings = timings,
        errorMessage = null
      )
    }

    // 失败 / 空句子：尽量读取 meta 中的中文错误消息，任何非法长度都安全降级
    var message: String? = null
    if (pcmByteLen >= 0 && metaByteLen > 0) {
      val end = metaOffset + metaByteLen.toLong()
      if (metaOffset >= 0 && end <= packet.size.toLong()) {
        message = readUtf8(packet, metaOffset, metaByteLen)
      }
    }
    if (message.isNullOrBlank()) {
      message = when (status) {
        GlintTtsConstants.STATUS_EMPTY_SENTENCE -> "空句子"
        else -> "语音合成失败（错误码 $status）"
      }
    }
    return SynthPacketResult(
      status = status,
      sampleRate = if (sampleRate > 0) sampleRate else GlintTtsConstants.SAMPLE_RATE,
      durationMs = if (durationMs > 0) durationMs else 0,
      pcm16 = ShortArray(0),
      timings = emptyList(),
      errorMessage = message
    )
  }

  private fun readUtf8(packet: ByteArray, offset: Long, length: Int): String? {
    if (length <= 0) return ""
    if (offset < 0 || offset > packet.size.toLong() - length.toLong()) return null
    return try {
      String(packet, offset.toInt(), length, Charsets.UTF_8)
    } catch (t: Throwable) {
      null
    }
  }

  private fun parseTimings(meta: String?): List<TtsTiming> {
    if (meta.isNullOrBlank()) return emptyList()
    return try {
      val array = JSONArray(meta)
      val result = ArrayList<TtsTiming>(array.length())
      for (i in 0 until array.length()) {
        val obj = array.optJSONObject(i) ?: continue
        result.add(
          TtsTiming(
            utf16Start = obj.optInt("utf16Start", 0),
            utf16End = obj.optInt("utf16End", 0),
            startMs = obj.optInt("startMs", 0),
            endMs = obj.optInt("endMs", 0),
            text = obj.optString("text", "")
          )
        )
      }
      result
    } catch (t: Throwable) {
      emptyList()
    }
  }
}
