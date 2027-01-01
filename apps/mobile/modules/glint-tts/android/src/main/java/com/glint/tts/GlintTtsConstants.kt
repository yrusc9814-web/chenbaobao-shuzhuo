package com.glint.tts

/**
 * 单个音色资产的规格。
 *
 * 字段与 `apps/mobile/src/tts/tts-voices.ts` 与 Rust 侧资产表逐字节一致。
 */
data class VoiceSpec(
  val voiceId: String,
  val displayName: String,
  val isBundled: Boolean,
  val remotePath: String,
  val assetPath: String?,
  val sizeBytes: Long,
  val sha256: String,
  val urls: List<String>
)

object GlintTtsConstants {
  // ---- 内置资产（打包阶段放入 APK assets/）----
  const val ASSET_YOMI_PATH = "tts/mili-yomi-zh-q4_1.gguf"
  const val YOMI_REMOTE_PATH = "mili-yomi-zh/mili-yomi-zh-q4_1.gguf"
  const val YOMI_SIZE_BYTES = 1969088L
  const val YOMI_SHA256 = "fe32d8f5f578ffae197ff47a2e3851adc4b15ceafe1a2394245f40fe69d10a7d"

  const val ASSET_SUQING_PATH = "tts/mili-tts-zh-suqing-q8_0.gguf"
  const val SUQING_SIZE_BYTES = 5054688L
  const val SUQING_SHA256 = "37d2f9f1754fe12b677038dc17d2cbfef2ca4c29d0d1af244312efb31af5c8f0"

  // ---- 合成协议常量 ----
  const val STATUS_OK = 0
  const val STATUS_EMPTY_SENTENCE = 100
  const val SAMPLE_RATE = 24000
  const val DEFAULT_VOICE_ID = "suqing"

  // ---- 音色双源基址（固定模型提交）----
  const val PRIMARY_BASE_URL =
    "https://hf-mirror.com/kevinzhow/mili-tts/resolve/71f78eee0a7c6c8b4baec279e146149ae69ad8e4"
  const val FALLBACK_BASE_URL =
    "https://huggingface.co/kevinzhow/mili-tts/resolve/71f78eee0a7c6c8b4baec279e146149ae69ad8e4"

  const val VOICE_LINXI_REMOTE_PATH = "mili-tts-zh/mili-tts-zh-linxi-q8_0.gguf"
  const val VOICE_LUCHUAN_REMOTE_PATH = "mili-tts-zh/mili-tts-zh-luchuan-q8_0.gguf"
  const val VOICE_SUQING_REMOTE_PATH = "mili-tts-zh/mili-tts-zh-suqing-q8_0.gguf"

  const val LINXI_SIZE_BYTES = 5054688L
  const val LINXI_SHA256 = "8896fa5bcf90febedffa89674152c9da0a23a58ae4e03b5997af30d185a0c12e"
  const val LUCHUAN_SIZE_BYTES = 5054688L
  const val LUCHUAN_SHA256 = "4628d5b23f1f43fc59fee7ba1264cd3b62963849cc3648ccb3e2e3e2db86193e"

  val VOICE_SPECS: List<VoiceSpec> = listOf(
    VoiceSpec(
      voiceId = "suqing",
      displayName = "苏晴",
      isBundled = true,
      remotePath = VOICE_SUQING_REMOTE_PATH,
      assetPath = ASSET_SUQING_PATH,
      sizeBytes = SUQING_SIZE_BYTES,
      sha256 = SUQING_SHA256,
      urls = emptyList()
    ),
    VoiceSpec(
      voiceId = "linxi",
      displayName = "林溪",
      isBundled = false,
      remotePath = VOICE_LINXI_REMOTE_PATH,
      assetPath = null,
      sizeBytes = LINXI_SIZE_BYTES,
      sha256 = LINXI_SHA256,
      urls = listOf(
        "$PRIMARY_BASE_URL/$VOICE_LINXI_REMOTE_PATH",
        "$FALLBACK_BASE_URL/$VOICE_LINXI_REMOTE_PATH"
      )
    ),
    VoiceSpec(
      voiceId = "luchuan",
      displayName = "陆川",
      isBundled = false,
      remotePath = VOICE_LUCHUAN_REMOTE_PATH,
      assetPath = null,
      sizeBytes = LUCHUAN_SIZE_BYTES,
      sha256 = LUCHUAN_SHA256,
      urls = listOf(
        "$PRIMARY_BASE_URL/$VOICE_LUCHUAN_REMOTE_PATH",
        "$FALLBACK_BASE_URL/$VOICE_LUCHUAN_REMOTE_PATH"
      )
    )
  )

  fun findVoice(voiceId: String): VoiceSpec? = VOICE_SPECS.firstOrNull { it.voiceId == voiceId }

  fun voiceIds(): List<String> = VOICE_SPECS.map { it.voiceId }
}
