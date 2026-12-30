import { dismissDemoPackId } from './app-meta';
import { DEMO_BOOK_CATALOG } from './demo-packs';
import type { SqliteDriver, SqliteTransactionExecutor } from './driver';
import { setHighlightShareInTransaction } from './highlight-store';
import { isLocalContentSourceType, type LibraryBookSourceType } from './library-store';
import { executeAtomicSyncWrite } from './outbox';
import {
  normalizePendingOutboxEventsForBook,
  purgePendingPrivateOutboxEventsForBook,
} from './pending-book-events';
import { clearDrillSessionForBook, clearPracticeStateForBookInTransaction } from './practice-store';

export interface BookRemovalPreview {
  readonly bookId: string;
  readonly title: string;
  readonly sourceType: LibraryBookSourceType;
  readonly packId: string | null;
  readonly mode: 'permanent' | 'remove_local';
  readonly highlightCount: number;
  readonly sharedHighlightCount: number;
  /** 移除后能否在书房底部 / 底栏「+」里一键离线找回。 */
  readonly canRestoreBuiltinOffline: boolean;
}

interface RemovableBookRow {
  readonly id: string;
  readonly title: string;
  readonly source_type: LibraryBookSourceType;
  readonly pack_id: string | null;
}

interface PackBookRow {
  readonly source_type: string;
  readonly pack_version: number | null;
  readonly archived: number;
}

/** 离线找回资格判定输入：当前行的来源 / 版本与同 `pack_id` 的全部行。 */
export interface BuiltinDemoRestoreEligibilityInput {
  readonly sourceType: LibraryBookSourceType;
  readonly packId: string | null;
  readonly packVersion: number | null;
  readonly packRows: readonly {
    readonly source_type: string;
    readonly pack_version: number | null;
    readonly archived: number;
  }[];
}

/**
 * 判断一本书是否具备纯离线找回资格（纯函数，复用 `DEMO_BOOK_CATALOG`）：
 * - 必须是目录内的 `demo_pack` 且版本不高于目录期望版本（已升级的高版本书绝不承诺降级恢复）；
 * - 同 `pack_id` 下不得存在非 `demo_pack` 归档冲突；
 * - 同 `pack_id` 下不得存在高于目录期望版本的归档 `demo_pack` 行。
 */
export function canRestoreBuiltinDemoBookOffline(
  input: BuiltinDemoRestoreEligibilityInput,
): boolean {
  if (input.sourceType !== 'demo_pack' || input.packId === null) {
    return false;
  }
  const catalogEntry = DEMO_BOOK_CATALOG.find((entry) => entry.packId === input.packId);
  if (catalogEntry === undefined) {
    return false;
  }
  if (input.packVersion !== null && input.packVersion > catalogEntry.expectedPackVersion) {
    return false;
  }
  if (
    input.packRows.some((row) => row.archived !== 0 && row.source_type !== 'demo_pack')
  ) {
    return false;
  }
  if (
    input.packRows.some(
      (row) =>
        row.archived !== 0 &&
        row.source_type === 'demo_pack' &&
        row.pack_version !== null &&
        row.pack_version > catalogEntry.expectedPackVersion,
    )
  ) {
    return false;
  }
  return true;
}

async function resolveCanRestoreBuiltinOffline(
  executor: SqliteTransactionExecutor,
  book: {
    readonly source_type: string;
    readonly pack_id: string | null;
    readonly pack_version: number | null;
  },
): Promise<boolean> {
  if (book.source_type !== 'demo_pack' || book.pack_id === null) {
    return false;
  }
  const packRows = await executor.getAll<PackBookRow>(
    'SELECT source_type, pack_version, archived FROM books WHERE pack_id = ?',
    [book.pack_id],
  );
  return canRestoreBuiltinDemoBookOffline({
    sourceType: book.source_type as LibraryBookSourceType,
    packId: book.pack_id,
    packVersion: book.pack_version,
    packRows,
  });
}

function isPermanentRemoval(book: RemovableBookRow): boolean {
  return book.pack_id === null && isLocalContentSourceType(book.source_type);
}

export async function previewBookRemoval(
  driver: SqliteDriver,
  bookId: string,
): Promise<BookRemovalPreview | null> {
  const row = await driver.getFirst<RemovableBookRow & {
    pack_version: number | null;
    highlight_count: number;
    shared_highlight_count: number;
  }>(
    `SELECT b.id, b.title, b.source_type, b.pack_id, b.pack_version,
            COUNT(h.id) AS highlight_count,
            COUNT(CASE WHEN h.shared_to_club = 1 THEN 1 END) AS shared_highlight_count
       FROM books b
       LEFT JOIN highlights h ON h.book_id = b.id AND h.member_id IS NULL AND h.deleted_at_ms IS NULL
      WHERE b.id = ? AND b.archived = 0
      GROUP BY b.id`,
    [bookId],
  );
  if (row === null) {
    return null;
  }
  return {
    bookId: row.id,
    title: row.title,
    sourceType: row.source_type,
    packId: row.pack_id,
    mode: isPermanentRemoval(row) ? 'permanent' : 'remove_local',
    highlightCount: row.highlight_count,
    sharedHighlightCount: row.shared_highlight_count,
    canRestoreBuiltinOffline: await resolveCanRestoreBuiltinOffline(driver, row),
  };
}

export interface DeleteBookFromLibraryInput {
  readonly bookId: string;
  readonly unshareClubHighlights?: boolean;
  readonly localDate: string;
  readonly nowMs?: number;
  /** 调用方预览时的移除模式；传入则事务内比对，不匹配时中止且不改动正文 / 归档态。 */
  readonly expectedMode?: 'permanent' | 'remove_local';
  /** 调用方预览时的离线找回资格；传入则事务内比对，不匹配时返回 `stale: true`。 */
  readonly expectedCanRestoreBuiltinOffline?: boolean;
}

/** 移除本机书籍内容，历史记录按书籍来源保留。 */
export async function deleteBookFromLibrary(
  driver: SqliteDriver,
  input: DeleteBookFromLibraryInput,
): Promise<{
  readonly deleted: boolean;
  readonly canRestoreBuiltinOffline?: boolean;
  readonly stale?: boolean;
}> {
  const { bookId } = input;
  const outcome = await executeAtomicSyncWrite(driver, async (context) => {
    const { tx, nowMs } = context;
    const book = await tx.getFirst<RemovableBookRow & { readonly pack_version: number | null }>(
      'SELECT id, title, source_type, pack_id, pack_version FROM books WHERE id = ? AND archived = 0',
      [bookId],
    );
    if (book === null) {
      return { deleted: false as const };
    }

    // 在清空正文与归档之前先按实际行计算模式与离线找回资格；与调用方预览期望不符时
    // 立即中止事务并返回 stale，绝不清空正文或改动归档状态。
    const actualMode: 'permanent' | 'remove_local' = isPermanentRemoval(book)
      ? 'permanent'
      : 'remove_local';
    const actualCanRestoreBuiltinOffline = await resolveCanRestoreBuiltinOffline(tx, book);
    const modeMismatch =
      input.expectedMode !== undefined && input.expectedMode !== actualMode;
    const restoreMismatch =
      input.expectedCanRestoreBuiltinOffline !== undefined &&
      input.expectedCanRestoreBuiltinOffline !== actualCanRestoreBuiltinOffline;
    if (modeMismatch || restoreMismatch) {
      return { deleted: false as const, stale: true as const };
    }

    let canRestoreBuiltinOffline = false;
    if (actualMode === 'permanent') {
      await purgePendingPrivateOutboxEventsForBook(tx, bookId);
      await tx.run('DELETE FROM books WHERE id = ?', [bookId]);
    } else {
      if (input.unshareClubHighlights === true) {
        const sharedHighlights = await tx.getAll<{ id: string }>(
          `SELECT id FROM highlights
            WHERE book_id = ? AND member_id IS NULL AND deleted_at_ms IS NULL AND shared_to_club = 1
            ORDER BY id`,
          [bookId],
        );
        for (const highlight of sharedHighlights) {
          await setHighlightShareInTransaction(context, {
            highlightId: highlight.id,
            sharedToClub: false,
            localDate: input.localDate,
          });
        }
      }
      if (book.pack_id !== null) {
        if (isLocalContentSourceType(book.source_type)) {
          await normalizePendingOutboxEventsForBook(tx, { bookId, packId: book.pack_id });
        }
        await tx.run('DELETE FROM club_peer_highlights_cache WHERE pack_id = ?', [book.pack_id]);
        if (book.source_type === 'demo_pack') {
          await dismissDemoPackId(tx, book.pack_id, nowMs);
        }
      }
      await tx.run("UPDATE chapters SET paragraphs_json = '[]' WHERE book_id = ?", [bookId]);
      await tx.run('UPDATE books SET archived = 1, updated_at_ms = ? WHERE id = ?', [nowMs, bookId]);
      // 在同一原子事务内按实际被归档行重新校验离线找回资格（绝不信任调用方预览快照）。
      canRestoreBuiltinOffline = await resolveCanRestoreBuiltinOffline(tx, book);
    }
    await clearPracticeStateForBookInTransaction(tx, bookId, nowMs);
    return { deleted: true as const, canRestoreBuiltinOffline };
  }, input.nowMs === undefined ? {} : { nowMs: input.nowMs });

  if (outcome.deleted) {
    clearDrillSessionForBook(driver, bookId);
  }
  return outcome;
}
