/**
 * 朗读模块源码守卫（VAN-429）。
 *
 * 纯静态源码检查：不加载 React Native；覆盖 Rust workspace、Android 原生层、
 * `.gitignore` 与 TS 封装在 Node 下的安全降级。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import * as glintTts from '../../../modules/glint-tts/src';
import {
  TTS_FALLBACK_BASE_URL,
  TTS_PRIMARY_BASE_URL,
  TTS_VOICES,
  TTS_YOMI_ASSET,
} from '../tts-voices';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../../../..');
const MODULE_DIR = path.join(REPO_ROOT, 'apps', 'mobile', 'modules', 'glint-tts');

function readModuleFile(relativePath: string): string {
  const fullPath = path.join(MODULE_DIR, relativePath);
  if (!existsSync(fullPath)) {
    throw new Error(`缺少文件：${path.relative(REPO_ROOT, fullPath)}`);
  }
  return readFileSync(fullPath, 'utf8');
}

function findDirectoryByName(rootDir: string, targetName: string): string | null {
  if (!existsSync(rootDir)) {
    return null;
  }
  const queue = [rootDir];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === 'target' || entry.name === 'node_modules' || entry.name === '.git') {
        continue;
      }
      const full = path.join(current, entry.name);
      if (entry.name === targetName) {
        return full;
      }
      queue.push(full);
    }
  }
  return null;
}

function collectFiles(rootDir: string, extension: string): string[] {
  if (!existsSync(rootDir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, extension));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(extension)) {
      out.push(full);
    }
  }
  return out;
}

function matchCount(source: string, pattern: RegExp): number {
  const matches = source.match(pattern);
  return matches ? new Set(matches).size : 0;
}

describe('Rust workspace 源码守卫', () => {
  it('顶层 Cargo.toml：三成员 / resolver 3 / rust 1.87 / panic unwind / cdylib / 禁用项', () => {
    const cargo = readModuleFile('rust/Cargo.toml');
    const membersMatch = /members\s*=\s*\[([\s\S]*?)\]/.exec(cargo);
    expect(membersMatch).not.toBeNull();
    const members = (membersMatch?.[1] ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    expect(members.length).toBe(3);
    expect(cargo).toMatch(/resolver\s*=\s*"3"/);
    expect(cargo).toMatch(/rust-version\s*=\s*"1\.87"/);
    expect(cargo).not.toMatch(/rust-version\s*=\s*"1\.85"/);
    expect(cargo).toMatch(/\[profile\.release\][\s\S]*panic\s*=\s*"unwind"/);
    expect(cargo).not.toMatch(/panic\s*=\s*"abort"/);
    expect(cargo).toMatch(/crate-type\s*=\s*\[[^\]]*"cdylib"/);
    expect(cargo).not.toContain('chibi-yomi');
    expect(cargo).not.toContain('wasm-bindgen');
    expect(cargo).not.toMatch(/\bgit\s*=/);
    expect(cargo).not.toContain('[patch');
    expect(cargo).toMatch(/^jni\s*=\s*"0\.21/m);
  });

  it('chibi-tts 无 web.rs，lib.rs 不含 mod web', () => {
    const crateDir = findDirectoryByName(path.join(MODULE_DIR, 'rust'), 'chibi-tts');
    expect(crateDir).not.toBeNull();
    const webFiles = collectFiles(crateDir!, 'web.rs');
    expect(webFiles).toEqual([]);
    const libPath = path.join(crateDir!, 'src', 'lib.rs');
    expect(existsSync(libPath)).toBe(true);
    const libSource = readFileSync(libPath, 'utf8');
    expect(libSource).not.toMatch(/\bmod\s+web\b/);
  });

  it('rust-toolchain.toml：stable 通道，不含 1.97.1', () => {
    const toolchain = readModuleFile('rust/rust-toolchain.toml');
    expect(toolchain).toMatch(/channel\s*=\s*"stable"/);
    expect(toolchain).not.toContain('1.97.1');
  });

  it('.cargo/config.toml：两个 Android 目标均启用 16KB 页对齐', () => {
    const config = readModuleFile('rust/.cargo/config.toml');
    for (const target of ['aarch64-linux-android', 'x86_64-linux-android']) {
      expect(config).toContain(target);
      expect(config).toMatch(
        new RegExp(`${target.replace(/\./g, '\\.')}[\\s\\S]{0,800}max-page-size=16384`),
      );
    }
  });

  it('LICENSE 与 NOTICE 归属信息完整', () => {
    const license = readModuleFile('rust/LICENSE');
    expect(license).toContain('Apache License');
    expect(license).toContain('2.0');
    const notice = readModuleFile('rust/NOTICE');
    expect(notice).toContain('mili-tts');
    expect(notice).toContain('chibi_tts_flutter');
  });

  it('src/engine.rs：MandarinEngine / EmptySentence / 100，不含日语与 YomiModel', () => {
    const engine = readModuleFile('rust/src/engine.rs');
    expect(engine).toContain('MandarinEngine');
    expect(engine).toContain('EmptySentence');
    expect(engine).toContain('100');
    expect(engine).not.toContain('ja-l1-1');
    expect(engine).not.toContain('YomiModel');
  });

  it('src/jni_bridge.rs：7 个 JNI 导出函数 + catch_unwind + JObject 实例方法 + jni 0.21 惯用 API', () => {
    const jni = readModuleFile('rust/src/jni_bridge.rs');
    expect(jni).toContain('catch_unwind');
    expect(
      matchCount(jni, /Java_com_glint_tts_GlintTtsNativeBridge_native[A-Za-z0-9_]+/g),
    ).toBeGreaterThanOrEqual(7);
    // byte_array_from_bytes 直接走 jni 0.21 原生拷贝 API，read_byte_array 走 convert_byte_array
    expect(jni).toContain('byte_array_from_slice');
    expect(jni).toContain('convert_byte_array');
    expect(jni).toContain('mut env: JNIEnv<');
    // Kotlin object 实例方法：第二参数是 JObject 而非 JClass
    expect(jni).toContain('JObject');
    expect(jni).not.toContain('JClass');
    expect(jni.match(/_obj: JObject<'local>/g) ?? []).toHaveLength(7);
  });

  it('src/ffi.rs：8 个 glint_tts_* 导出函数', () => {
    const ffi = readModuleFile('rust/src/ffi.rs');
    expect(matchCount(ffi, /\bfn\s+(glint_tts_[A-Za-z0-9_]+)/g)).toBeGreaterThanOrEqual(8);
  });
});

describe('Android 原生层源码守卫', () => {
  it('expo-module.config.json 注册 GlintTtsModule', () => {
    expect(readModuleFile('expo-module.config.json')).toContain('com.glint.tts.GlintTtsModule');
  });

  it('AndroidManifest.xml 声明前台服务 / 唤醒锁与播放服务', () => {
    const manifest = readModuleFile('android/src/main/AndroidManifest.xml');
    for (const token of [
      'FOREGROUND_SERVICE',
      'FOREGROUND_SERVICE_MEDIA_PLAYBACK',
      'WAKE_LOCK',
      'foregroundServiceType="mediaPlayback"',
      'com.glint.tts.GlintTtsPlaybackService',
    ]) {
      expect(manifest).toContain(token);
    }
  });

  it('consumer-rules.pro 保留 JNI 桥接类', () => {
    expect(readModuleFile('android/consumer-rules.pro')).toContain(
      '-keep class com.glint.tts.GlintTtsNativeBridge',
    );
  });

  it('原生 Events 与 TS 封装事件名一致', () => {
    const moduleSource = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsModule.kt',
    );
    for (const eventName of Object.values(glintTts.TTS_NATIVE_EVENTS)) {
      expect(moduleSource).toContain(`"${eventName}"`);
    }
  });

  it('Kotlin 源码包含播放会话 / 唤醒锁 / 下载与常量对齐要素', () => {
    const kotlinDir = path.join(MODULE_DIR, 'android', 'src', 'main', 'java', 'com', 'glint', 'tts');
    expect(existsSync(kotlinDir)).toBe(true);
    const files = collectFiles(kotlinDir, '.kt');
    expect(files.length).toBeGreaterThan(0);
    const sources = files.map((file) => readFileSync(file, 'utf8')).join('\n');

    for (const token of [
      'MediaSession',
      'PARTIAL_WAKE_LOCK',
      'setWillPauseWhenDucked(true)',
      'ACTION_AUDIO_BECOMING_NOISY',
      '.gguf.part',
      'SHA-256',
      'startForeground',
      'FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK',
      TTS_PRIMARY_BASE_URL,
      TTS_FALLBACK_BASE_URL,
    ]) {
      expect(sources).toContain(token);
    }
    expect(sources).toMatch(/getPlaybackHeadPosition|playbackHeadPosition/);
    expect(sources).toMatch(/STATUS_EMPTY_SENTENCE[^\n]*100/);

    // 章节自然结束宽限收尾（防锁屏跨章前台服务被提前 stop 后重启受限）
    expect(sources).toContain('CHAPTER_END_GRACE_MS');
    expect(sources).toContain('chapterEndGraceRunnable');
    expect(sources).toContain('expireChapterEndGrace');
    // 删除音色与播放控制串行协调
    expect(sources).toContain('handleVoiceDeleted');
    expect(sources).toContain('releaseIfActiveVoice');
    // AudioTrack 尾帧停滞保护
    expect(sources).toContain('TAIL_STALL_MS');
    expect(sources).toContain('playedElapsedMs');
    // 内置资产不冗余落盘（直接读 APK assets）
    expect(sources).toContain('readAssetBytes');

    // 批次 18C 返修：MTE 合法负值句柄、按书听书秒数、会话代际、删音色三态、ERROR 退前台回收
    const engineManager = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsEngineManager.kt',
    );
    expect(engineManager).toContain('if (newHandle == 0L)');
    expect(engineManager).not.toContain('if (newHandle <= 0L)');

    const playbackController = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsPlaybackController.kt',
    );
    for (const token of [
      'pendingListeningMsByBook',
      'drainListeningSecondsByBook',
      'restoreListeningSeconds',
      'playbackSessionId',
      'VoiceDeleteCoordination',
      'FALLBACK_FAILED',
      'onForegroundServiceStartFailed',
      'FGS_START_FAILED',
      'AUDIO_FOCUS_DENIED',
      'isChapterContinuation',
      'continuationSleepBlocked',
    ]) {
      expect(playbackController).toContain(token);
    }
    expect(playbackController).not.toContain('pendingListeningMs: Long');

    const voiceManager = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsVoiceManager.kt',
    );
    expect(voiceManager).toContain('voiceLocks');
    expect(voiceManager).toContain('lockFor(');
    // 删除非原子兜底写正式文件逻辑
    expect(voiceManager).not.toContain('FileOutputStream(target)');
    expect(voiceManager).toContain('part.renameTo(target)');
    expect(voiceManager).toContain('保存音色文件失败，请重试');

    const service = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsPlaybackService.kt',
    );
    expect(service).toContain('"stopped", "idle", "error"');
    expect(service).toContain('controller.onForegroundServiceStartFailed(');
    expect(service).toContain('stopIfInactive()');

    const moduleSource = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsModule.kt',
    );
    expect(moduleSource).toContain('drainListeningSecondsByBook');
    expect(moduleSource).toContain('restoreListeningSeconds');
    expect(moduleSource).toContain('FALLBACK_FAILED');
    expect(moduleSource).toContain('默认音色加载失败，已取消删除');

    // setSpeed 不再把当前句音量强行重置为 1f（避免破坏睡前最后 3 秒淡出），且成功更新后发射状态
    const controller = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsPlaybackController.kt',
    );
    const setSpeedBody = /fun setSpeed\(speed: Double, expectedSessionId: Long\? = null\): Boolean \{([\s\S]*?)\n  \}/.exec(
      controller,
    );
    expect(setSpeedBody).not.toBeNull();
    expect(setSpeedBody?.[1] ?? '').not.toContain('setVolume');
    expect(setSpeedBody?.[1] ?? '').toContain('emitStateChangedBody');

    for (const spec of [...TTS_VOICES, TTS_YOMI_ASSET]) {
      expect(sources).toContain(spec.sha256);
      expect(sources).toContain(spec.remotePath);
      expect(sources).toContain(String(spec.sizeBytes));
    }
  });
});

describe('.gitignore 忽略原生构建产物', () => {
  it('忽略 rust target、jniLibs 与 assets/tts 下的 gguf', () => {
    const gitignore = readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    for (const line of [
      'apps/mobile/modules/glint-tts/rust/target/',
      'apps/mobile/modules/glint-tts/android/src/main/jniLibs/',
      'apps/mobile/modules/glint-tts/android/src/main/assets/tts/*.gguf',
    ]) {
      expect(gitignore).toContain(line);
    }
  });
});

describe('批次 18D 二次复审收口契约', () => {
  it('gguf.rs：未检查整数运算全部消除并内置溢出单测', () => {
    const gguf = readModuleFile('rust/crates/chibi-core/src/gguf.rs');
    for (const token of [
      '.checked_mul(',
      '.checked_add(',
      '.checked_next_multiple_of(',
      '.try_fold(',
      'raw.len() != expected_bytes',
      'expected_bytes > isize::MAX as usize',
      'usize::try_from(',
      '#[cfg(test)]',
      'mod tests',
    ]) {
      expect(gguf).toContain(token);
    }
    for (const testName of [
      'rejects_overflowing_dimension_product',
      'rejects_overflowing_f32_byte_size',
      'rejects_zero_alignment',
      'rejects_overflowing_tensor_offset',
      'rejects_truncated_string_length',
      'rejects_truncated_array_count',
      'rejects_deeply_nested_arrays',
    ]) {
      expect(gguf).toContain(testName);
    }
  });

  it('GlintTtsEngineManager.kt：下载音色加载前做 SHA-256 校验并缓存文件指纹', () => {
    const engineManager = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsEngineManager.kt',
    );
    for (const token of [
      'verifyDownloadedVoiceFile(',
      'MessageDigest.getInstance("SHA-256")',
      'file.inputStream()',
      'VerifiedVoiceFile',
      'verifiedVoiceFiles',
      'lastModified',
      '音色文件校验失败（已被篡改或损坏）',
    ]) {
      expect(engineManager).toContain(token);
    }
    const loadIndex = engineManager.indexOf('verifyDownloadedVoiceFile(voiceId, voiceFile, spec)');
    const createIndex = engineManager.indexOf('nativeCreateFromPaths(');
    expect(loadIndex).toBeGreaterThan(-1);
    expect(createIndex).toBeGreaterThan(loadIndex);
  });

  it('GlintTtsPlaybackController.kt：原子续播认领、会话级阻断、提交复核、统一帧结算与令牌复核', () => {
    const controller = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsPlaybackController.kt',
    );
    for (const token of [
      'expectedPlaybackSessionId',
      'expectedSourceChapterIndex',
      'continuationClaimedSessionId',
      'sleepBlockedSessionId',
      'settleListeningFramesLocked',
      'pendingListeningRemainderNumByBook',
      'pendingResumeGeneration',
      'STALE_TOKEN',
      'ObtainedPacket',
      'abortStartFailure',
      'releaseContinuationClaim(',
      'startPlaybackService(expectedGeneration: Int)',
      'EXTRA_GENERATION',
      'onForegroundServiceStartFailed(expectedGeneration: Int = -1)',
    ]) {
      expect(controller).toContain(token);
    }
    // 快照按当前书精确取桶（不回退汇总值）。
    expect(controller).toContain(
      'val currentBookPendingMs = if (p != null) {\n        pendingListeningMsByBook[p.bookId] ?: 0L\n      } else {',
    );
    // start 失败路径锁外释焦点 / 耳机监听。
    for (const branch of ['FGS_START_FAILED', 'AUDIO_FOCUS_DENIED']) {
      const emitIndex = controller.indexOf(`emitError("${branch}"`);
      const before = controller.slice(Math.max(0, emitIndex - 400), emitIndex);
      expect(before).toContain('abortStartFailure(gen)');
      expect(before).toContain('dropAudioFocus()');
      expect(before).toContain('unregisterNoisyReceiver()');
    }
    // 所有错误与定时事件都带 playbackSessionId。
    const emitErrorBody = /private fun emitError\([\s\S]*?\n  \}/.exec(controller)?.[0] ?? '';
    expect(emitErrorBody).toContain('"playbackSessionId" to sessionId');
    expect(controller.match(/"playbackSessionId" to playbackSessionId/g)?.length ?? 0).toBeGreaterThanOrEqual(7);
  });

  it('GlintTtsPlaybackService.kt：前台失败按代际回调并提前返回 START_NOT_STICKY', () => {
    const service = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsPlaybackService.kt',
    );
    expect(service).toContain('const val EXTRA_GENERATION = "com.glint.tts.extra.GENERATION"');
    expect(service).toContain('private fun tryEnterForeground(): Boolean');
    expect(service).toContain('controller.onForegroundServiceStartFailed(expectedGen)');
    expect(service).not.toContain('ensureForeground');
    expect(service).not.toContain('onForegroundServiceStartFailed(-1)');
    expect(service).toContain('val expectedGen = intent?.getIntExtra(EXTRA_GENERATION, -1) ?: -1');
    // onCreate 立即尝试前台化（5 秒规则），但绝不在无代际时误杀控制器或无条件 stopSelf
    const onCreateBody = /override fun onCreate\(\) \{([\s\S]*?)\n  \}/.exec(service)?.[1] ?? '';
    expect(onCreateBody).toContain('if (tryEnterForeground()) {');
    expect(onCreateBody).not.toContain('onForegroundServiceStartFailed');
    expect(onCreateBody).not.toContain('stopSelf');
    // tryEnterForeground：buildNotification 位于 try 内、先带媒体播放类型再降级无类型
    const tryEnterBody =
      /private fun tryEnterForeground\(\): Boolean \{([\s\S]*?)\n  \}/.exec(service)?.[1] ?? '';
    expect(tryEnterBody).toContain('buildNotification()');
    expect(tryEnterBody.indexOf('try {')).toBeGreaterThan(-1);
    expect(tryEnterBody.indexOf('try {')).toBeLessThan(
      tryEnterBody.indexOf('buildNotification()'),
    );
    expect(tryEnterBody).toContain('FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK');
    expect(tryEnterBody).not.toContain('onForegroundServiceStartFailed');
    expect(tryEnterBody).not.toContain('stopSelf');
    // onStartCommand：只有携带真实代际（>= 0）才回调失败，并按 startId 停止避免误杀更新命令
    expect(service).toContain('if (!tryEnterForeground()) {');
    expect(service).toContain('if (expectedGen >= 0) {');
    expect(service).toContain('stopSelf(startId)');
    const guardIndex = service.indexOf('if (!tryEnterForeground()) {');
    const whenIndex = service.indexOf('when (intent?.action)', guardIndex);
    expect(guardIndex).toBeGreaterThan(-1);
    expect(whenIndex).toBeGreaterThan(guardIndex);
  });

  it('GlintTtsVoiceManager.kt：下载终态互斥、锁内登记 activeDownloads 与锁外 disconnect', () => {
    const voiceManager = readModuleFile(
      'android/src/main/java/com/glint/tts/GlintTtsVoiceManager.kt',
    );
    for (const token of [
      'var terminal: Boolean = false',
      'private fun claimTerminal(',
      'activeDownloads[voiceId] = task',
      'if (task.cancelled.get() || task.terminal) throw CancelledException()',
      'if (activeDownloads[spec.voiceId] !== task || task.terminal) return false',
      'task.terminal = true',
      'activeDownloads.remove(spec.voiceId, task)',
      'connectionToDisconnect = task.connection',
    ]) {
      expect(voiceManager).toContain(token);
    }
    // 发布阶段仅执行一次原子 rename：失败保留原目标、清理临时分片并报错，绝不做 target.delete() 二次挪动。
    expect(voiceManager).toContain('val moved = part.renameTo(target)');
    expect(voiceManager).not.toContain('if (!moved && target.exists())');
    expect(voiceManager).not.toMatch(/if \(target\.delete\(\)\) moved = part\.renameTo\(target\)/);
    expect(voiceManager).not.toContain('if (target.exists()) target.delete()\n        var moved');
    expect(voiceManager).toContain('invalidateVoiceVerificationCache(spec.voiceId)');
    // cancelTask 中 disconnect 必须在锁外。
    const cancel = /private fun cancelTask\([\s\S]*?\n  \}/.exec(voiceManager)?.[0] ?? '';
    const unlockIndex = cancel.indexOf('\n    }\n');
    const disconnectIndex = cancel.indexOf('connectionToDisconnect?.disconnect()');
    const emitIndex = cancel.indexOf('emit(spec.voiceId, "cancelled"');
    expect(unlockIndex).toBeGreaterThan(-1);
    expect(disconnectIndex).toBeGreaterThan(unlockIndex);
    expect(emitIndex).toBeGreaterThan(disconnectIndex);
  });

  it('TS 桥接事件与载荷补齐会话号字段', () => {
    const index = readModuleFile('src/index.ts');
    expect(index).toContain('readonly expectedPlaybackSessionId?: number;');
    expect(index).toContain('readonly expectedSourceChapterIndex?: number;');
    const errorInterface = /export interface TtsErrorEvent \{[\s\S]*?\n\}/.exec(index)?.[0] ?? '';
    expect(errorInterface).toContain('readonly playbackSessionId?: number;');
    const sleepInterface =
      /export interface TtsSleepTimerFinishedEvent \{[\s\S]*?\n\}/.exec(index)?.[0] ?? '';
    expect(sleepInterface).toContain('readonly playbackSessionId?: number;');
  });
});

describe('批次 18E-1 原生状态机与原子性契约', () => {
  const controller = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsPlaybackController.kt',
  );
  const service = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsPlaybackService.kt',
  );
  const moduleSource = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsModule.kt',
  );
  const voiceManager = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsVoiceManager.kt',
  );
  const engineManager = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsEngineManager.kt',
  );

  it('GlintTtsPlaybackController.kt：PauseReason 枚举 + pauseInternal 先于状态判断撤销瞬态恢复资格', () => {
    expect(controller).toContain(
      'private enum class PauseReason { NONE, USER, TRANSIENT_FOCUS, PERMANENT_FOCUS, NOISY, SLEEP_TIMER }',
    );
    expect(controller).toContain('fun pause(): Boolean = pauseInternal(PauseReason.USER)');
    expect(controller).toContain(
      'private fun resumeInternal(',
    );
    expect(controller).toContain('fromTransientFocus: Boolean = false');
    const pauseBody =
      /private fun pauseInternal\(reason: PauseReason\): Boolean \{([\s\S]*?)\n  \}/.exec(
        controller,
      )?.[1] ?? '';
    expect(pauseBody).toContain('if (reason != PauseReason.TRANSIENT_FOCUS)');
    expect(pauseBody).toContain('transientResumeSessionId = -1L');
    expect(pauseBody).toContain('pendingResumeGeneration = -1');
    expect(pauseBody.indexOf('transientResumeSessionId = -1L')).toBeGreaterThan(-1);
    expect(pauseBody.indexOf('transientResumeSessionId = -1L')).toBeLessThan(
      pauseBody.indexOf('if (state != PlaybackState.PLAYING) return false'),
    );
    expect(pauseBody).toContain('if (reason == PauseReason.TRANSIENT_FOCUS)');
    // 焦点回归核验绑定会话号 + 代际并原子清零
    expect(controller).toContain('transientResumeSessionId == playbackSessionId');
    expect(controller).toContain('transientResumeGeneration == generation');
    expect(controller).toContain('pauseInternal(PauseReason.TRANSIENT_FOCUS)');
    expect(controller).toContain('pauseInternal(PauseReason.PERMANENT_FOCUS)');
    expect(controller).toContain('pauseInternal(PauseReason.NOISY)');
  });

  it('GlintTtsPlaybackController.kt：tick 定时到期无论状态都撤销瞬态恢复资格', () => {
    const expireIndex = controller.indexOf('if (remaining <= 0L) {');
    expect(expireIndex).toBeGreaterThan(-1);
    const expireBlock = controller.slice(expireIndex, expireIndex + 700);
    expect(expireBlock).toContain('transientResumeSessionId = -1L');
    expect(expireBlock).toContain('transientResumeGeneration = -1');
    expect(expireBlock).toContain('pendingResumeGeneration = -1');
    expect(expireBlock).toContain('pauseReason = PauseReason.SLEEP_TIMER');
  });

  it('GlintTtsPlaybackController.kt：onForegroundServiceStartFailed 拒绝负代际且 start/stop 清空暂停状态', () => {
    const failIndex = controller.indexOf(
      'fun onForegroundServiceStartFailed(expectedGeneration: Int = -1) {',
    );
    expect(failIndex).toBeGreaterThan(-1);
    expect(controller.slice(failIndex, failIndex + 400)).toContain(
      'if (expectedGeneration < 0) return',
    );
    for (const stateClear of ['start(', 'stop(']) {
      expect(controller).toContain(stateClear);
    }
    expect(controller).toContain('pauseReason = PauseReason.NONE');
    expect(controller).toContain('transientResumeSessionId = -1L');
    expect(controller).toContain('transientResumeGeneration = -1');
  });

  it('GlintTtsPlaybackController.kt：睡眠定时续播纯会话语义 + 控制命令会话校验', () => {
    const applySleepBody =
      /private fun applySleepTimerFromPayloadLocked\(p: ParsedPayload, now: Long\) \{([\s\S]*?)\n  \}/.exec(
        controller,
      )?.[1] ?? '';
    expect(applySleepBody).toContain('if (p.isChapterContinuation) {');
    expect(applySleepBody).not.toContain('clearedDuringGrace');
    expect(applySleepBody).not.toContain('sleepTimerMode == mode && sleepDeadlineMs > now');
    expect(controller).toContain(
      'fun setSpeed(speed: Double, expectedSessionId: Long? = null): Boolean',
    );
    expect(controller).toContain(
      'fun setSleepTimer(mode: String, minutes: Int, expectedSessionId: Long? = null): Boolean',
    );
    const setSleepBody =
      /fun setSleepTimer\(mode: String, minutes: Int, expectedSessionId: Long\? = null\): Boolean \{([\s\S]*?)\n  \}/.exec(
        controller,
      )?.[1] ?? '';
    expect(setSleepBody).toContain('hasActiveSession');
    expect(setSleepBody).toContain('playbackSessionId != expectedSessionId');
  });

  it('GlintTtsPlaybackController.kt：getPlaybackSnapshot 不混用旧书/旧章持久化偏移', () => {
    const snapshotBody =
      /fun getPlaybackSnapshot\(\): Map<String, Any\?> \{([\s\S]*?)\n  \}/.exec(controller)?.[1] ??
      '';
    expect(snapshotBody).toContain('val persistedMatchesSession = activeSessionBookId == null || (');
    expect(snapshotBody).toContain('pBookId == activeSessionBookId');
    expect(snapshotBody).toContain('pChapterIndex == activeSessionChapterIndex');
    expect(snapshotBody).toContain('queueStartLocalCharOffset');
    expect(snapshotBody).toContain('val resolvedParagraphIndex = result["paragraphIndex"] as? Int');
    expect(snapshotBody).toContain('resolvedParagraphIndex == pParagraphIndex');
    expect(snapshotBody).toContain('activeSessionBookId == null ||');
  });

  it('GlintTtsModule.kt：空 Context 返回 null 且 setSpeed/setSleepTimer 透传 expectedSessionId', () => {
    const snapshotFn =
      /Function\("getPlaybackSnapshot"\) \{([\s\S]*?)\n    \}/.exec(moduleSource)?.[1] ?? '';
    expect(snapshotFn).toContain('if (ctx == null)');
    expect(snapshotFn).toContain('null');
    expect(snapshotFn).not.toContain('emptyMap');
    expect(moduleSource).toContain('setSpeed(speed, expected)');
    expect(moduleSource).toContain('setSleepTimer(mode, minutes, expected)');
    expect(moduleSource).toContain('expectedSessionId?.takeIf { it.isFinite() && it > 0.0 }?.toLong()');
    expect(moduleSource).toContain('invalidateVoiceVerificationCache(voiceId)');
  });

  it('GlintTtsVoiceManager / GlintTtsEngineManager：无二次挪动、无覆盖写兜底、校验缓存可失效', () => {
    expect(voiceManager).not.toContain('if (!moved && target.exists())');
    expect(voiceManager).not.toMatch(/if \(target\.delete\(\)\) moved = part\.renameTo\(target\)/);
    expect(engineManager).not.toContain('FileOutputStream(target)');
    const writeCacheBody =
      /private fun writeCacheAtomically\(target: File, bytes: ByteArray\): Boolean \{([\s\S]*?)\n  \}/.exec(
        engineManager,
      )?.[1] ?? '';
    expect(writeCacheBody).toContain('tmp.renameTo(target)');
    expect(writeCacheBody).not.toContain('target.delete()');
    expect(engineManager).toContain('fun invalidateVoiceVerificationCache(voiceId: String)');
    expect(service).toContain('private fun tryEnterForeground(): Boolean');
  });

  it('GlintTtsPlaybackService.kt：onCreate 不带代际失败回调且 onStartCommand 按 startId 停止', () => {
    const onCreateBody = /override fun onCreate\(\) \{([\s\S]*?)\n  \}/.exec(service)?.[1] ?? '';
    expect(onCreateBody).toContain('if (tryEnterForeground()) {');
    expect(onCreateBody).not.toContain('onForegroundServiceStartFailed');
    expect(onCreateBody).not.toContain('stopSelf');
    expect(service).toContain('stopIfInactive(startId)');
    expect(service).toContain('if (expectedGen >= 0) {');
  });
});

describe('批次 18F 原生并发与快照契约（N-V3-01 / N-V3-02 / N-V3-08）', () => {
  const controller = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsPlaybackController.kt',
  );
  const startBody =
    /fun start\(raw: Map<String, Any\?>\): Boolean \{([\s\S]*?)\n  \}/.exec(controller)?.[1] ?? '';
  const pauseBody =
    /private fun pauseInternal\(reason: PauseReason\): Boolean \{([\s\S]*?)\n  \}/.exec(
      controller,
    )?.[1] ?? '';
  const resumeBody = /private fun resumeInternal\([\s\S]*?\n  \}/.exec(controller)?.[0] ?? '';
  const snapshotBody =
    /fun getPlaybackSnapshot\(\): Map<String, Any\?> \{([\s\S]*?)\n  \}/.exec(controller)?.[1] ??
    '';

  it('N-V3-01：start 被并发取消时释放焦点/耳机监听，且提交 PLAYING 后才写快照与注册监听', () => {
    expect(startBody).toContain('var shouldCleanupCancelledStart = false');
    expect(startBody).toContain(
      'if (state != PlaybackState.PLAYING && state != PlaybackState.LOADING && !waitingTransientGain) {',
    );
    expect(startBody).toContain('shouldCleanupCancelledStart = true');
    const notStartedIndex = startBody.indexOf('if (!started) {');
    const cleanupBlock = startBody.slice(notStartedIndex, notStartedIndex + 260);
    expect(cleanupBlock).toContain('if (shouldCleanupCancelledStart) {');
    expect(cleanupBlock).toContain('dropAudioFocus()');
    expect(cleanupBlock).toContain('unregisterNoisyReceiver()');
    const registerIndex = startBody.lastIndexOf('registerNoisyReceiver(gen)');
    const tickerIndex = startBody.lastIndexOf('startTicker()');
    const persistIndex = startBody.lastIndexOf('persistSnapshotNow(persistPara, persistOff, gen)');
    expect(registerIndex).toBeGreaterThan(notStartedIndex);
    expect(tickerIndex).toBeGreaterThan(notStartedIndex);
    expect(persistIndex).toBeGreaterThan(notStartedIndex);
    expect(persistIndex).toBeGreaterThan(registerIndex);
    expect(persistIndex).toBeGreaterThan(tickerIndex);
  });

  it('N-V3-02：pauseInternal 重武装瞬态恢复，resumeInternal 在途校验且等待焦点回归时不误释放焦点', () => {
    expect(pauseBody).toContain(
      'else if (state == PlaybackState.PAUSED && payload != null && pendingResumeGeneration == generation)',
    );
    expect(pauseBody).toContain('pendingResumeGeneration = -1');
    expect(pauseBody).toContain('pauseReason = PauseReason.TRANSIENT_FOCUS');
    expect(pauseBody).toContain('transientResumeSessionId = playbackSessionId');
    expect(pauseBody).toContain('transientResumeGeneration = generation');

    expect(resumeBody).toContain('val stillPendingBeforeFocus = synchronized(lock)');
    expect(resumeBody).toContain('pendingResumeGeneration == resumeGen && generation == resumeGen');
    expect(resumeBody).toContain('if (!stillPendingBeforeFocus) return false');
    const stillIndex = resumeBody.indexOf('val stillPendingBeforeFocus');
    const focusRequestIndex = resumeBody.indexOf('if (!requestAudioFocus())');
    expect(stillIndex).toBeGreaterThan(-1);
    expect(focusRequestIndex).toBeGreaterThan(stillIndex);
    expect(resumeBody).toContain('var errorBody: Map<String, Any?>? = null');
    expect(resumeBody).toContain('if (pendingResumeGeneration == resumeGen) {');
    expect(resumeBody).toContain('pauseReason = PauseReason.NONE');
    expect(resumeBody).toContain('transientResumeSessionId = -1L');
    expect(resumeBody).toContain('transientResumeGeneration = -1');
    expect(resumeBody).toContain('"code" to "AUDIO_FOCUS_DENIED"');
    expect(resumeBody).toContain('errorBody?.let { emitErrorBody(it) }');
    expect(resumeBody).toContain('val waitingTransientGain =');
    expect(resumeBody).toContain('state == PlaybackState.PAUSED &&');
    expect(resumeBody).toContain('pauseReason == PauseReason.TRANSIENT_FOCUS &&');
    expect(resumeBody).toContain('transientResumeSessionId == playbackSessionId &&');
    expect(resumeBody).toContain('transientResumeGeneration == generation &&');
    expect(resumeBody).toContain(
      'if (state != PlaybackState.PLAYING && state != PlaybackState.LOADING && !waitingTransientGain)',
    );
  });

  it('N-V3-08：getPlaybackSnapshot 回填 localCharOffset 前校验段号与持久化一致', () => {
    expect(snapshotBody).toContain(
      'val resolvedParagraphIndex = result["paragraphIndex"] as? Int',
    );
    const fillIndex = snapshotBody.indexOf('if (result["localCharOffset"] == null) {');
    expect(fillIndex).toBeGreaterThan(-1);
    const fillBlock = snapshotBody.slice(fillIndex, fillIndex + 420);
    expect(fillBlock).toContain('activeSessionBookId == null ||');
    expect(fillBlock).toContain('persistedMatchesSession && resolvedParagraphIndex == pParagraphIndex');
    expect(fillBlock).toContain('pLocalCharOffset');
    expect(fillBlock).toContain('queueStartLocalCharOffset');
  });
});

describe('批次 18G 原生契约守护（MAJOR-01 / MAJOR-04 / MAJOR-05）', () => {
  const controller = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsPlaybackController.kt',
  );
  const moduleSource = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsModule.kt',
  );
  const indexSource = readModuleFile('src/index.ts');

  function ktFunctionBody(source: string, signature: string): string {
    const start = source.indexOf(signature);
    if (start < 0) {
      return '';
    }
    const tail = source.slice(start);
    const end = tail.indexOf('\n  }\n');
    return end >= 0 ? tail.slice(0, end + 4) : tail;
  }

  it('MAJOR-01：全类代际递增点同步撤销旧 pendingResumeGeneration，pause/resume/失败回调同口径', () => {
    const functionStarts = [...controller.matchAll(/^  (?:private |internal )?fun /gm)].map(
      (match) => match.index ?? 0,
    );
    functionStarts.push(controller.length);
    let generationIncrements = 0;
    for (let index = 0; index < functionStarts.length - 1; index += 1) {
      const chunk = controller.slice(functionStarts[index], functionStarts[index + 1]);
      const gens = chunk.match(/generation \+= 1/g)?.length ?? 0;
      if (gens === 0) {
        continue;
      }
      generationIncrements += gens;
      expect(chunk).toContain('pendingResumeGeneration = -1');
    }
    expect(generationIncrements).toBeGreaterThanOrEqual(10);
    const abortBody = ktFunctionBody(controller, 'private fun abortStartFailure(gen: Int)');
    expect(abortBody).toContain('generation += 1');
    expect(abortBody).toContain('pendingResumeGeneration = -1');
    const setVoiceBody = ktFunctionBody(controller, 'fun setVoice(voiceId: String): Boolean {');
    expect(setVoiceBody).toContain('generation += 1');
    expect(setVoiceBody).toContain('pendingResumeGeneration = -1');
    const jumpBody = ktFunctionBody(
      controller,
      'private fun jumpTo(target: Int, resetCompleted: Boolean): Boolean {',
    );
    expect(jumpBody).toContain('generation += 1');
    expect(jumpBody).toContain('pendingResumeGeneration = -1');

    const pauseBody = ktFunctionBody(
      controller,
      'private fun pauseInternal(reason: PauseReason): Boolean {',
    );
    expect(pauseBody).toContain(
      'else if (state == PlaybackState.PAUSED && payload != null && pendingResumeGeneration == generation)',
    );

    const failBody = ktFunctionBody(
      controller,
      'fun onForegroundServiceStartFailed(expectedGeneration: Int = -1) {',
    );
    expect(failBody).toContain('if (expectedGeneration != generation) {');
    expect(failBody).not.toContain('expectedGeneration != pendingResumeGeneration');
    expect(failBody).not.toContain('pendingResumeGeneration >= 0');
    expect(failBody).toContain(
      'val resuming = state == PlaybackState.PAUSED && pendingResumeGeneration == generation &&',
    );

    const resumeBody = ktFunctionBody(controller, 'private fun resumeInternal(');
    expect(resumeBody).toContain('val stillPendingBeforeFocus = synchronized(lock) {');
    expect(resumeBody).toContain('if (!ok && pendingResumeGeneration == resumeGen) {');
    const stillBlock = resumeBody.slice(
      resumeBody.indexOf('val stillPendingBeforeFocus'),
      resumeBody.indexOf('if (!stillPendingBeforeFocus) return false'),
    );
    expect(stillBlock).toContain('pendingResumeGeneration = -1');
    expect(resumeBody).toContain('if (state == PlaybackState.PAUSED && generation == resumeGen) {');
    expect(resumeBody).toContain('if (pendingResumeGeneration == resumeGen) {');
    expect(resumeBody).toContain('transientResumeSessionId == playbackSessionId &&');
    expect(resumeBody).toContain('transientResumeGeneration == generation &&');
  });

  it('MAJOR-04：末章收尾停播带原生原子条件（会话号 + 章号 + 宽限 LOADING）', () => {
    const stopGraceBody = ktFunctionBody(
      controller,
      'fun stopIfChapterEndGrace(expectedSessionId: Long, expectedChapterIndex: Int): Boolean {',
    );
    expect(stopGraceBody).not.toBe('');
    expect(stopGraceBody).toContain('if (expectedSessionId <= 0L) return false');
    expect(stopGraceBody).toContain('playbackSessionId != expectedSessionId');
    expect(stopGraceBody).toContain('p.chapterIndex != expectedChapterIndex');
    expect(stopGraceBody).toContain('chapterEndGraceRunnable == null');
    expect(stopGraceBody).toContain('state != PlaybackState.LOADING');
    expect(stopGraceBody).toContain('clearChapterEndGraceLocked()');
    expect(stopGraceBody).toContain('generation += 1');
    expect(stopGraceBody).toContain('pendingResumeGeneration = -1');
    expect(stopGraceBody).toContain('state = PlaybackState.STOPPED');
    expect(stopGraceBody).toContain('dropAudioFocus()');
    expect(stopGraceBody).toContain('unregisterNoisyReceiver()');
    expect(stopGraceBody).toContain('return true');
    expect(controller).toContain('fun stop(): Boolean {');

    expect(moduleSource).toContain('AsyncFunction("stopIfChapterEndGrace")');
    expect(moduleSource).toContain(
      'if (!expectedSessionId.isFinite() || expectedSessionId <= 0.0)',
    );
    expect(moduleSource).toContain('GlintTtsPlaybackController.get(ctx).stopIfChapterEndGrace(');

    expect(indexSource).toContain(
      'stopIfChapterEndGrace(expectedSessionId: number, expectedChapterIndex: number): Promise<boolean>;',
    );
    expect(indexSource).toContain('export async function stopTtsIfChapterEndGrace(');
    expect(indexSource).toContain(
      'native.stopIfChapterEndGrace(Math.floor(expectedSessionId), Math.floor(expectedChapterIndex))',
    );
  });

  it('MAJOR-04：TS 导出在 Node 环境与非法参数下安全返回 false', async () => {
    expect(await glintTts.stopTtsIfChapterEndGrace(1, 0)).toBe(false);
    expect(await glintTts.stopTtsIfChapterEndGrace(0, 0)).toBe(false);
    expect(await glintTts.stopTtsIfChapterEndGrace(-1, 0)).toBe(false);
    expect(await glintTts.stopTtsIfChapterEndGrace(Number.NaN, 0)).toBe(false);
    expect(await glintTts.stopTtsIfChapterEndGrace(1, Number.NaN)).toBe(false);
  });

  it('MAJOR-05：提交后的监听注册与快照写盘绑定当前代际', () => {
    const registerBody = ktFunctionBody(
      controller,
      'private fun registerNoisyReceiver(expectedGeneration: Int? = null) {',
    );
    expect(registerBody).toContain('if (expectedGeneration != null &&');
    expect(registerBody).toContain(
      'generation != expectedGeneration || state != PlaybackState.PLAYING',
    );
    expect(registerBody).toContain('appContext.registerReceiver(noisyReceiver, filter');
    expect(registerBody).toContain('if (generation != expectedGeneration &&');
    expect(registerBody).toContain('state != PlaybackState.PLAYING &&');
    expect(registerBody).toContain('state != PlaybackState.LOADING');
    expect(registerBody).toContain('synchronized(noisyReceiverLock) {');
    expect(registerBody).toContain('appContext.unregisterReceiver(noisyReceiver)');

    const persistBody = ktFunctionBody(controller, 'private fun persistSnapshotNow(');
    expect(persistBody).toContain('expectedGeneration: Int? = null');
    expect(persistBody).toContain(
      'generation != expectedGeneration || state != PlaybackState.PLAYING',
    );
    expect(persistBody).toContain('bookId = p.bookId');
    expect(persistBody).toContain('chapterIndex = p.chapterIndex');
    expect(persistBody).toContain('chapterSlot = p.chapterSlotText');
    expect(persistBody).toContain(
      'writePrefs(bid, chapterIndex, chapterSlot, paragraphIndex, localCharOffset',
    );

    const startBody = ktFunctionBody(controller, 'fun start(raw: Map<String, Any?>): Boolean {');
    expect(startBody).toContain('registerNoisyReceiver(gen)');
    expect(startBody).toContain('persistSnapshotNow(persistPara, persistOff, gen)');
    const loopIndex = startBody.lastIndexOf('audioExecutor.execute { runAudioLoop(gen) }');
    const stillIndex = startBody.indexOf('var stillPlaying = false');
    const emitIndex = startBody.lastIndexOf('emitStateChanged() // playing');
    expect(loopIndex).toBeGreaterThan(-1);
    expect(stillIndex).toBeGreaterThan(-1);
    expect(loopIndex).toBeLessThan(stillIndex);
    expect(emitIndex).toBeGreaterThan(stillIndex);
    const stillBlock = startBody.slice(stillIndex, emitIndex);
    expect(stillBlock).toContain('if (generation == gen && state == PlaybackState.PLAYING) {');
    expect(stillBlock).toContain('else if (generation == gen && state == PlaybackState.PAUSED) {');
    expect(stillBlock).toContain('stillPlaying = true');
    expect(stillBlock).toContain('pausedInSameGen = true');
    expect(stillBlock).toContain('shouldCleanupLateCancel = true');
    expect(stillBlock).toContain('dropAudioFocus()');
    expect(stillBlock).toContain('unregisterNoisyReceiver()');

    const resumeBody = ktFunctionBody(controller, 'private fun resumeInternal(');
    expect(resumeBody).toContain('registerNoisyReceiver(resumeGen)');
  });
});

describe('批次 18H 原生最终定点收口契约（F-01 / F-02 / F-03）', () => {
  const controller = readModuleFile(
    'android/src/main/java/com/glint/tts/GlintTtsPlaybackController.kt',
  );
  const startBody =
    /fun start\(raw: Map<String, Any\?>\): Boolean \{([\s\S]*?)\n  \}/.exec(controller)?.[1] ?? '';
  const resumeBody = /private fun resumeInternal\([\s\S]*?\n  \}/.exec(controller)?.[0] ?? '';
  const registerBody =
    /private fun registerNoisyReceiver\([\s\S]*?\n  \}/.exec(controller)?.[0] ?? '';
  const unregisterBody =
    /private fun unregisterNoisyReceiver\(\) \{([\s\S]*?)\n  \}/.exec(controller)?.[0] ?? '';

  it('F-02：start 登记 activeLoopGeneration 后立刻无条件提交音频循环，同代际暂停不丢焦点', () => {
    const notStartedIndex = startBody.indexOf('if (!started) {');
    const loopIndex = startBody.indexOf('audioExecutor.execute { runAudioLoop(gen) }');
    const registerIndex = startBody.indexOf('registerNoisyReceiver(gen)');
    const tickerIndex = startBody.indexOf('startTicker()');
    const persistIndex = startBody.indexOf('persistSnapshotNow(persistPara, persistOff, gen)');
    expect(notStartedIndex).toBeGreaterThan(-1);
    expect(loopIndex).toBeGreaterThan(notStartedIndex);
    expect(registerIndex).toBeGreaterThan(loopIndex);
    expect(tickerIndex).toBeGreaterThan(registerIndex);
    expect(persistIndex).toBeGreaterThan(tickerIndex);

    const secondCheck = startBody.slice(persistIndex);
    expect(secondCheck).toContain('var pausedInSameGen = false');
    expect(secondCheck).toContain('else if (generation == gen && state == PlaybackState.PAUSED) {');
    expect(secondCheck).toContain('pausedInSameGen = true');
    expect(secondCheck).toContain('val waitingTransientGain =');
    expect(secondCheck).toContain('!waitingTransientGain');
    const pausedBranchIndex = secondCheck.indexOf('if (pausedInSameGen) {');
    expect(pausedBranchIndex).toBeGreaterThan(-1);
    const pausedBranch = secondCheck.slice(pausedBranchIndex, pausedBranchIndex + 180);
    expect(pausedBranch).toContain('return true');
    expect(pausedBranch).not.toContain('dropAudioFocus()');
    expect(pausedBranch).not.toContain('unregisterNoisyReceiver()');
    const emitIndex = secondCheck.indexOf('emitStateChanged() // playing');
    expect(emitIndex).toBeGreaterThan(pausedBranchIndex);
  });

  it('F-01：resumeInternal 同步 FGS / 焦点失败均在锁内原子构造含会话号的 errorBody', () => {
    const fgsIndex = resumeBody.indexOf('if (!startPlaybackService(resumeGen)) {');
    const focusIndex = resumeBody.indexOf('if (!requestAudioFocus()) {');
    const loopIndex = resumeBody.indexOf('var resumeLoopGen = -1');
    expect(fgsIndex).toBeGreaterThan(-1);
    expect(focusIndex).toBeGreaterThan(fgsIndex);
    expect(loopIndex).toBeGreaterThan(focusIndex);

    const fgsBlock = resumeBody.slice(fgsIndex, focusIndex);
    expect(fgsBlock).toContain('var errorBody: Map<String, Any?>? = null');
    expect(fgsBlock).toContain('if (pendingResumeGeneration == resumeGen) {');
    expect(fgsBlock).toContain('if (state == PlaybackState.PAUSED && generation == resumeGen) {');
    expect(fgsBlock).toContain('"code" to "FGS_START_FAILED"');
    expect(fgsBlock).toContain('"playbackSessionId" to playbackSessionId');
    expect(fgsBlock).toContain('errorBody?.let { emitErrorBody(it) }');
    expect(fgsBlock).not.toContain('emitError(');

    const focusBlock = resumeBody.slice(focusIndex, loopIndex);
    expect(focusBlock).toContain('var errorBody: Map<String, Any?>? = null');
    expect(focusBlock).toContain('if (pendingResumeGeneration == resumeGen) {');
    expect(focusBlock).toContain('if (state == PlaybackState.PAUSED && generation == resumeGen) {');
    expect(focusBlock).toContain('"code" to "AUDIO_FOCUS_DENIED"');
    expect(focusBlock).toContain('"playbackSessionId" to playbackSessionId');
    expect(focusBlock).toContain('errorBody?.let { emitErrorBody(it) }');
    expect(focusBlock).not.toContain('emitError(');
  });

  it('F-03：noisyReceiverLock 串行化注册与反注册，回滚直接在锁内反注册', () => {
    expect(controller).toContain('private val noisyReceiverLock = Any()');
    expect(registerBody).toContain('synchronized(noisyReceiverLock) {');
    expect((registerBody.match(/synchronized\(lock\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    const rollbackIndex = registerBody.indexOf('if (rollback) {');
    expect(rollbackIndex).toBeGreaterThan(-1);
    const rollbackBlock = registerBody.slice(rollbackIndex, rollbackIndex + 220);
    expect(rollbackBlock).toContain('noisyReceiverRegistered = false');
    expect(rollbackBlock).toContain('appContext.unregisterReceiver(noisyReceiver)');
    expect(rollbackBlock).not.toContain('unregisterNoisyReceiver()');

    expect(unregisterBody).toContain('synchronized(noisyReceiverLock) {');
    expect(unregisterBody).toContain('if (!noisyReceiverRegistered) return');
    expect(unregisterBody).toContain('appContext.unregisterReceiver(noisyReceiver)');
  });
});

describe('TS 封装在无原生模块环境下的安全降级', () => {
  it('Node 环境不可用且不抛错', async () => {
    expect(glintTts.isGlintTtsAvailable()).toBe(false);
    expect(glintTts.isTtsModuleLinked()).toBe(false);
  });

  it('方法返回安全默认值', async () => {
    expect(await glintTts.getVoiceStatuses()).toEqual([]);
    expect(await glintTts.cancelVoiceDownload('linxi')).toBe(false);
    expect(await glintTts.deleteVoice('linxi')).toEqual({ voiceId: 'linxi', deleted: false });
    expect((await glintTts.downloadVoice('linxi')).success).toBe(false);
    expect(await glintTts.startPlayback({} as never)).toBe(false);
    expect(await glintTts.pausePlayback()).toBe(false);
    expect(await glintTts.resumePlayback()).toBe(false);
    expect(await glintTts.stopPlayback()).toBe(false);
    expect(await glintTts.nextTtsSentence()).toBe(false);
    expect(await glintTts.prevTtsSentence()).toBe(false);
    expect(await glintTts.seekToParagraph(0, 0)).toBe(false);
    expect(await glintTts.setTtsVoice('suqing')).toBe(false);
    expect(await glintTts.setTtsSpeed(1.0)).toBe(false);
    expect(await glintTts.setTtsSleepTimer('off', 0)).toBe(false);
    expect(await glintTts.getTtsPlaybackSnapshot()).toBeNull();
    expect(await glintTts.drainTtsListeningSeconds()).toBe(0);
    expect(await glintTts.drainTtsListeningSecondsByBook()).toEqual({});
    expect(await glintTts.restoreTtsListeningSeconds('book-1', 30)).toBe(false);
    expect(await glintTts.restoreTtsListeningSeconds('', 30)).toBe(false);
    expect(await glintTts.restoreTtsListeningSeconds('book-1', 0)).toBe(false);
    expect(await glintTts.splitTtsSentences('abc')).toEqual([]);
  });

  it('订阅器返回 no-op remove 且不抛错', () => {
    const subscriptions = [
      glintTts.addTtsProgressListener(() => {}),
      glintTts.addTtsStateChangedListener(() => {}),
      glintTts.addTtsChapterCompletedListener(() => {}),
      glintTts.addTtsVoiceDownloadProgressListener(() => {}),
      glintTts.addTtsErrorListener(() => {}),
      glintTts.addTtsSleepTimerFinishedListener(() => {}),
    ];
    for (const subscription of subscriptions) {
      expect(() => subscription.remove()).not.toThrow();
    }
  });
});
