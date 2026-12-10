import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, it } from 'vitest';
import * as vscode from 'vscode';
import {
  computeHeatBackgroundColor,
  computeHeatStripColor,
  DEFAULT_BLAME_COLUMN_WIDTH,
  DEFAULT_BLAME_DATE_FORMAT,
  formatBlameAuthor,
  formatBlameDate,
  formatBlameGutterColumnText,
  formatBlameInlineText,
  measureDisplayWidth,
  padOrTruncateDisplayWidth,
  parseGitBlamePorcelain,
} from '../../src/git/gitBlameParser.ts';
import { GitBlameConfigReader } from '../../src/git/gitBlameConfig.ts';
import { GitBlameDecorationRenderer } from '../../src/git/gitBlameDecorations.ts';
import {
  registerGitBlameCommands,
  RiderGitBlameProvider,
} from '../../src/git/riderGitBlameProvider.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../../..');
const TEST_OUTPUT_ROOT = path.join(REPO_ROOT, 'test-output');

function createMockMemento(): vscode.Memento {
  const store = new Map<string, unknown>();
  return {
    keys: () => Array.from(store.keys()),
    get<T>(key: string, defaultValue?: T): T {
      return (store.has(key) ? store.get(key) : defaultValue) as T;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    },
  };
}

const SAMPLE_PORCELAIN = [
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1 1 2',
  'author 홍길동',
  'author-mail <hong@example.com>',
  'author-time 1760400000',
  'author-tz +0900',
  'summary Add CBUFFER_START block',
  'filename Assets/Shaders/Test.shader',
  '\tCBUFFER_START(UnityPerMaterial)',
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 2 2',
  '\t',
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 3 3 1',
  'author UnityBrain Agent',
  'author-mail <agent@unitybrain.local>',
  'author-time 1763600000',
  'author-tz +0900',
  'summary 한글 커밋 메시지 테스트',
  'filename Assets/Shaders/Test.shader',
  '\t    float _Metallic;',
  '0000000000000000000000000000000000000000 4 4 1',
  'author Not Committed Yet',
  'author-mail <not.committed.yet>',
  'author-time 1763900000',
  'author-tz +0900',
  'summary Version of Test.shader from index',
  'filename Assets/Shaders/Test.shader',
  '\tCBUFFER_END',
].join('\n');

describe('gitBlameParser', () => {
  it('parses porcelain output including empty lines, consecutive commits, Korean text, and uncommitted lines', () => {
    const parsed = parseGitBlamePorcelain(SAMPLE_PORCELAIN);
    assert.equal(parsed.length, 4);

    assert.equal(parsed[0].lineNumber, 1);
    assert.equal(parsed[0].isGroupStart, true);
    assert.equal(parsed[0].commit.author, '홍길동');
    assert.equal(parsed[0].commit.authorMail, 'hong@example.com');
    assert.equal(parsed[0].commit.shortSha, 'aaaaaaaa');

    assert.equal(parsed[1].lineNumber, 2);
    assert.equal(parsed[1].isGroupStart, false);
    assert.equal(parsed[1].commit.author, '홍길동');

    assert.equal(parsed[2].lineNumber, 3);
    assert.equal(parsed[2].isGroupStart, true);
    assert.equal(parsed[2].commit.author, 'UnityBrain Agent');
    assert.equal(parsed[2].commit.authorMail, 'agent@unitybrain.local');
    assert.equal(parsed[2].commit.summary, '한글 커밋 메시지 테스트');

    assert.equal(parsed[3].lineNumber, 4);
    assert.equal(parsed[3].commit.isUncommitted, true);
    assert.equal(parsed[3].commit.author, 'Not Committed Yet');
  });

  it('defaults to YY-MM-DD and supports arbitrary custom date tokens, author display modes, templates, and widths', () => {
    assert.equal(DEFAULT_BLAME_DATE_FORMAT, 'YY-MM-DD');
    assert.equal(DEFAULT_BLAME_COLUMN_WIDTH, 20);

    const parsed = parseGitBlamePorcelain(SAMPLE_PORCELAIN);
    const defaultDate = formatBlameDate(parsed[0].commit.authorTime);
    assert.match(defaultDate, /^\d{2}-\d{2}-\d{2}$/);
    assert.match(formatBlameDate(parsed[0].commit.authorTime, 'YYYY.MM.DD'), /^\d{4}\.\d{2}\.\d{2}$/);
    assert.match(formatBlameDate(parsed[0].commit.authorTime, 'MM/DD HH:mm'), /^\d{2}\/\d{2} \d{2}:\d{2}$/);

    // Author display modes
    assert.equal(formatBlameAuthor(parsed[0].commit, 'name'), '홍길동');
    assert.equal(formatBlameAuthor(parsed[0].commit, 'email'), 'hong@example.com');
    assert.equal(formatBlameAuthor(parsed[0].commit, 'emailLocalPart'), 'hong');
    assert.equal(formatBlameAuthor(parsed[0].commit, 'nameAndEmail'), '홍길동 <hong@example.com>');
    assert.equal(formatBlameAuthor(parsed[0].commit, 'none'), '');

    // Default column width = 20
    const col1 = formatBlameGutterColumnText(parsed[0]);
    const col2Grouped = formatBlameGutterColumnText(parsed[1], { groupConsecutiveCommits: true });
    const col3Email = formatBlameGutterColumnText(parsed[2], {
      authorDisplay: 'email',
      columnWidth: 28,
    });
    const colAuthorFirst = formatBlameGutterColumnText(parsed[2], {
      columnFormat: '${author}  ${date}',
      columnWidth: 20,
    });

    assert.equal(measureDisplayWidth(col1), 20);
    assert.equal(measureDisplayWidth(col2Grouped), 20);
    assert.equal(measureDisplayWidth(col3Email), 28);
    assert.equal(measureDisplayWidth(colAuthorFirst), 20);
    assert.ok(col1.includes('홍길동'));
    assert.equal(col2Grouped.trim(), '');
    assert.ok(col3Email.includes('agent@unitybrain'));
    // Trailing ${date} must remain intact even when ${author} precedes it and is truncated
    assert.match(colAuthorFirst.replace(/\u00a0/g, ' '), /\d{2}-\d{2}-\d{2}$/);
    assert.equal(measureDisplayWidth(padOrTruncateDisplayWidth('홍길동전설의개발자', 12)), 12);
  });

  it('formats inline current-line text as "author - date - summary" and computes heat colors', () => {
    const nowMs = 1763900000 * 1000;
    assert.equal(formatBlameDate(1763900000 - 30, 'relative', nowMs), '방금 전');
    assert.equal(formatBlameDate(1763900000 - 3600 * 5, 'relative', nowMs), '5시간 전');
    assert.equal(formatBlameDate(1763900000 - 86400 * 3, 'relative', nowMs), '3일 전');

    const parsed = parseGitBlamePorcelain(SAMPLE_PORCELAIN);
    const inline3 = formatBlameInlineText(parsed[2], { nowMs });
    assert.match(inline3.trim(), /^UnityBrain Agent - \d{2}-\d{2}-\d{2} - 한글 커밋 메시지 테스트$/);

    const inlineEmail = formatBlameInlineText(parsed[0], {
      authorDisplay: 'email',
      dateFormat: 'YYYY/MM/DD',
    });
    assert.match(inlineEmail.trim(), /^hong@example\.com - \d{4}\/\d{2}\/\d{2} - Add CBUFFER_START block$/);
    assert.equal(formatBlameInlineText(parsed[3], nowMs).trim(), 'Not Committed Yet');

    assert.equal(computeHeatStripColor(1763900000 - 86400, false, nowMs), '#38BDF8');
    assert.equal(computeHeatStripColor(0, true, nowMs), '#E5C07B');
    assert.equal(computeHeatBackgroundColor(1763900000 - 86400, false, nowMs), 'rgba(56, 139, 253, 0.34)');
    assert.equal(computeHeatBackgroundColor(0, true, nowMs), 'rgba(229, 192, 123, 0.20)');
  });
});

describe('RiderGitBlameProvider', () => {
  beforeEach(() => {
    vscode.__mock.reset();
  });

  it('keeps wordWrap ON while guarding wrapped continuation lines from invading the left blame column, avoids duplicate/$(icon) hover, supports simultaneous inline blame, and applies custom colors/widths', async () => {
    fs.mkdirSync(TEST_OUTPUT_ROOT, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(TEST_OUTPUT_ROOT, 'unitysense-blame-'));
    const filePath = path.join(tmpDir, 'Doc.md');
    const content = 'Line1\n\nLine3\nLine4';
    fs.writeFileSync(filePath, content, 'utf8');

    try {
      // Simulate user having wordWrap=on (and a leftover v1.1.4 wordWrap backup that must be restored)
      vscode.__mock.configStore.set('editor.wordWrap', 'off');
      vscode.__mock.configStore.set('[markdown].editor.wordWrap', 'off');
      vscode.__mock.configStore.set('unitySense.gitBlame.showGutterColumn', true);
      vscode.__mock.configStore.set('unitySense.gitBlame.inlineCurrentLine', true);

      const uri = vscode.Uri.file(filePath);
      const doc = vscode.__mock.createTextDocument(uri, content, 'markdown');
      const appliedDecorations = new Map<string, readonly unknown[]>();
      const editor = {
        document: doc,
        selection: new vscode.Selection(new vscode.Position(2, 0), new vscode.Position(2, 0)),
        setDecorations: (type: vscode.TextEditorDecorationType, ranges: readonly vscode.Range[] | readonly vscode.DecorationOptions[]) => {
          appliedDecorations.set(type.key, ranges);
        },
      } as unknown as vscode.TextEditor;
      vscode.window.activeTextEditor = editor;

      let lastUnsavedArg: string | undefined;
      const memento = createMockMemento();
      await memento.update('unitySense.gitBlame.wordWrapBackup.v1', {
        hadGlobal: true,
        previousGlobal: 'on',
        languageBackups: { markdown: { hadValue: false } },
      });
      const ctx = { globalState: memento } as unknown as vscode.ExtensionContext;
      const provider = new RiderGitBlameProvider(async (_fp, unsaved) => {
        lastUnsavedArg = unsaved;
        return SAMPLE_PORCELAIN;
      }, ctx);
      const cmds = registerGitBlameCommands(provider);

      await new Promise((r) => setTimeout(r, 10));
      await provider.refreshEditor(editor);

      // 1. Word-wrap stays ON (and any legacy v1.1.4 override is restored & cleared)
      assert.equal(vscode.__mock.configStore.get('editor.wordWrap'), 'on');
      assert.equal(vscode.__mock.configStore.has('[markdown].editor.wordWrap'), false);

      // 2. Left gutter column (4 lines), heat strip (4 lines), AND current-line inline blame (1 line) all render simultaneously!
      const fourLineDecos = Array.from(appliedDecorations.values()).filter(
        (arr) => arr.length === 4,
      ) as Array<readonly vscode.DecorationOptions[]>;
      const oneLineDecos = Array.from(appliedDecorations.values()).filter(
        (arr) => arr.length === 1,
      ) as Array<readonly vscode.DecorationOptions[]>;
      assert.equal(fourLineDecos.length, 2, 'Expected left column + heat strip decorations');
      assert.equal(oneLineDecos.length, 1, 'Expected simultaneous current-line inline blame decoration');
      assert.ok(
        oneLineDecos[0][0].renderOptions?.after?.contentText?.includes(
          'UnityBrain Agent - ',
        ),
      );
      assert.ok(
        oneLineDecos[0][0].renderOptions?.after?.contentText?.includes(
          ' - 한글 커밋 메시지 테스트',
        ),
      );

      // 3. Hover check: NO $(git-commit) or $(copy) text, and stripDecorations has NO hoverMessage (prevents duplicate hover!)
      const columnDeco = fourLineDecos.find((arr) =>
        arr[0].renderOptions?.before?.contentText?.includes('홍길동'),
      )!;
      const stripDeco = fourLineDecos.find((arr) =>
        arr[0].renderOptions?.before?.contentText === '▎',
      )!;
      assert.ok(columnDeco);
      assert.ok(stripDeco);
      assert.equal(columnDeco[0].renderOptions?.before?.width, '22ch');
      assert.equal(stripDeco[0].renderOptions?.before?.width, '1ch');
      assert.equal(stripDeco[0].hoverMessage, undefined, 'Strip decoration must NOT carry duplicate hoverMessage');
      const hoverMd = (columnDeco[0].hoverMessage as vscode.MarkdownString).value;
      assert.equal(hoverMd.includes('$('), false, 'Hover must NOT leak raw $(icon) syntax');
      assert.ok(hoverMd.includes('커밋 해시 복사'));

      // Move cursor to empty line 2 (index 1): inline decoration must omit hoverMessage so hover isn't duplicated at col 0
      editor.selection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(1, 0));
      vscode.__mock.emitters.onDidChangeTextEditorSelection.fire({
        textEditor: editor,
        selections: [editor.selection],
      });
      await provider.refreshEditor(editor);
      const emptyLineInline = Array.from(appliedDecorations.values()).find(
        (arr) => arr.length === 1,
      ) as readonly vscode.DecorationOptions[];
      assert.equal(emptyLineInline[0].hoverMessage, undefined);

      // 4. Custom email display, custom width, custom colors, and hidden accent bar
      vscode.__mock.configStore.set('unitySense.gitBlame.authorDisplay', 'email');
      vscode.__mock.configStore.set('unitySense.gitBlame.columnWidth', 26);
      vscode.__mock.configStore.set('unitySense.gitBlame.foregroundColor', '#AABBCC');
      vscode.__mock.configStore.set('unitySense.gitBlame.backgroundColor', '#112233');
      vscode.__mock.configStore.set('unitySense.gitBlame.accentBarColor', 'none');
      vscode.__mock.configStore.set('unitySense.gitBlame.inlineForegroundColor', '#DDEEFF');
      await provider.refreshEditor(editor);

      const customColDeco = Array.from(appliedDecorations.values()).find(
        (arr) => arr.length === 4,
      ) as readonly vscode.DecorationOptions[];
      assert.ok(customColDeco[0].renderOptions?.before?.contentText?.includes('hong@example.com'));
      assert.equal(customColDeco[0].renderOptions?.before?.width, '28ch');
      assert.equal(customColDeco[0].renderOptions?.before?.color, '#AABBCC');
      assert.equal(customColDeco[0].renderOptions?.before?.backgroundColor, '#112233');
      assert.equal(customColDeco[0].renderOptions?.before?.margin, '0 12px 0 0');
      const customInlineDeco = Array.from(appliedDecorations.values()).find(
        (arr) => arr.length === 1,
      ) as readonly vscode.DecorationOptions[];
      assert.equal(customInlineDeco[0].renderOptions?.after?.color, '#DDEEFF');

      // 5. Toggle OFF -> keeps wordWrap untouched and keeps inlineCurrentLine active!
      const toggledOff = await vscode.commands.executeCommand<boolean>('unitySense.toggleGitBlame', {
        uri,
        lineNumber: 2,
      });
      assert.equal(toggledOff, false);
      assert.equal(provider.isAnnotated(uri), false);
      assert.equal(vscode.__mock.configStore.get('editor.wordWrap'), 'on');

      // Dirty buffer check on toggle back ON
      (doc as { isDirty: boolean; version: number }).isDirty = true;
      (doc as { isDirty: boolean; version: number }).version = 2;
      const toggledOn = await vscode.commands.executeCommand<boolean>('unitySense.toggleGitBlame', {
        uri,
        lineNumber: 1,
      });
      assert.equal(toggledOn, true);
      assert.equal(lastUnsavedArg, content);

      for (const d of cmds) d.dispose();
      provider.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes real git blame on docs/AI_EXECUTION_PLAYBOOK.md with YY-MM-DD default format', async () => {
    const playbookPath = path.join(REPO_ROOT, 'docs', 'AI_EXECUTION_PLAYBOOK.md');
    const content = fs.readFileSync(playbookPath, 'utf8');
    const uri = vscode.Uri.file(playbookPath);
    const doc = vscode.__mock.createTextDocument(uri, content, 'markdown');
    const appliedDecorations = new Map<string, readonly vscode.DecorationOptions[]>();
    const editor = {
      document: doc,
      selection: new vscode.Selection(new vscode.Position(25, 0), new vscode.Position(25, 0)),
      setDecorations: (type: vscode.TextEditorDecorationType, ranges: readonly vscode.Range[] | readonly vscode.DecorationOptions[]) => {
        appliedDecorations.set(type.key, ranges as readonly vscode.DecorationOptions[]);
      },
    } as unknown as vscode.TextEditor;
    vscode.window.activeTextEditor = editor;
    vscode.__mock.configStore.set('unitySense.gitBlame.showGutterColumn', true);

    const provider = new RiderGitBlameProvider();
    await provider.refreshEditor(editor);

    const columnDecos = Array.from(appliedDecorations.values()).find(
      (arr) => arr.length > 40 && arr[23]?.renderOptions?.before?.contentText !== '▎',
    );
    assert.ok(columnDecos, 'Expected left blame column decorations on real repository file');
    for (let lineIdx = 23; lineIdx <= 38; lineIdx++) {
      const beforeText = columnDecos[lineIdx]?.renderOptions?.before?.contentText ?? '';
      assert.match(beforeText, /\d{2}-\d{2}-\d{2}/, `Expected YY-MM-DD date on line ${lineIdx + 1}`);
      assert.ok(beforeText.trim().length > 10, `Expected non-empty author on line ${lineIdx + 1}`);
    }

    provider.dispose();
  });

  it('gracefully ignores non-git or untracked files without throwing', async () => {
    fs.mkdirSync(TEST_OUTPUT_ROOT, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(TEST_OUTPUT_ROOT, 'unitysense-nogit-'));
    const filePath = path.join(tmpDir, 'Untracked.cs');
    fs.writeFileSync(filePath, 'public class Untracked {}', 'utf8');

    try {
      vscode.__mock.configStore.set('unitySense.gitBlame.showGutterColumn', false);
      const uri = vscode.Uri.file(filePath);
      const doc = vscode.__mock.createTextDocument(uri, 'public class Untracked {}', 'csharp');
      const editor = {
        document: doc,
        selection: new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0)),
        setDecorations: () => {},
      } as unknown as vscode.TextEditor;
      const provider = new RiderGitBlameProvider(async () => null);
      const result = await provider.toggleForEditor(editor);
      assert.equal(result, false);
      assert.equal(provider.isAnnotated(uri), false);
    provider.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('treats 64-zero SHA-256 hashes as uncommitted in parseGitBlamePorcelain', () => {
    const sha256Uncommitted = '0'.repeat(64);
    const sha256Committed = 'a'.repeat(64);
    const output = [
      `${sha256Committed} 1 1 1`,
      'author Alice',
      'author-mail <alice@example.com>',
      'author-time 1760400000',
      'author-tz +0900',
      'summary Initial commit',
      'filename Assets/Scripts/Foo.cs',
      '\tclass Foo {}',
      `${sha256Uncommitted} 2 2 1`,
      'author Not Committed Yet',
      'author-mail <not.committed.yet>',
      'author-time 1763900000',
      'author-tz +0900',
      'summary Version of Foo.cs from index',
      'filename Assets/Scripts/Foo.cs',
      '\t// edited line',
    ].join('\n');

    const parsed = parseGitBlamePorcelain(output);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].commit.isUncommitted, false);
    assert.equal(parsed[0].commit.author, 'Alice');
    assert.equal(parsed[1].commit.isUncommitted, true);
    assert.equal(parsed[1].commit.author, 'Not Committed Yet');
    assert.equal(parsed[1].commit.shortSha, '00000000');
  });

  it('preserves gutter decorations across concurrent renderInlineCurrentLine and split-pane editors', async () => {
    fs.mkdirSync(TEST_OUTPUT_ROOT, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(TEST_OUTPUT_ROOT, 'unitysense-split-blame-'));
    const filePath = path.join(tmpDir, 'Split.cs');
    const content = ['line1', 'line2', 'line3', 'line4'].join('\n');
    fs.writeFileSync(filePath, content, 'utf8');

    try {
      vscode.__mock.configStore.set('unitySense.gitBlame.enabled', true);
      vscode.__mock.configStore.set('unitySense.gitBlame.showGutterColumn', true);
      vscode.__mock.configStore.set('unitySense.gitBlame.inlineCurrentLine', true);

      const uri = vscode.Uri.file(filePath);
      const doc = vscode.__mock.createTextDocument(uri, content, 'csharp');

      let resolveBlame!: (val: string | null) => void;
      let notifyRunnerCalled!: () => void;
      const runnerCalled = new Promise<void>((resolve) => {
        notifyRunnerCalled = resolve;
      });
      const provider = new RiderGitBlameProvider(
        () => {
          notifyRunnerCalled();
          return new Promise<string | null>((resolve) => {
            resolveBlame = resolve;
          });
        },
      );

      const editor1Decos = new Map<string, readonly vscode.DecorationOptions[]>();
      const editor2Decos = new Map<string, readonly vscode.DecorationOptions[]>();
      const editor1 = {
        document: doc,
        selection: new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0)),
        setDecorations: (type: vscode.TextEditorDecorationType, ranges: readonly vscode.Range[] | readonly vscode.DecorationOptions[]) => {
          editor1Decos.set(type.key, ranges as readonly vscode.DecorationOptions[]);
        },
      } as unknown as vscode.TextEditor;
      const editor2 = {
        document: doc,
        selection: new vscode.Selection(new vscode.Position(2, 0), new vscode.Position(2, 0)),
        setDecorations: (type: vscode.TextEditorDecorationType, ranges: readonly vscode.Range[] | readonly vscode.DecorationOptions[]) => {
          editor2Decos.set(type.key, ranges as readonly vscode.DecorationOptions[]);
        },
      } as unknown as vscode.TextEditor;

      // Start concurrent refresh on both split editors, then fire cursor movement on editor1
      const p1 = provider.refreshEditor(editor1);
      const p2 = provider.refreshEditor(editor2);
      vscode.__mock.emitters.onDidChangeTextEditorSelection.fire({
        textEditor: editor1,
        selections: [editor1.selection],
      });

      // Wait until runner is invoked, then resolve blame output
      await runnerCalled;
      resolveBlame(SAMPLE_PORCELAIN);
      await Promise.all([p1, p2]);

      const e1Gutter = Array.from(editor1Decos.values()).find(
        (arr) => arr.length === 4 && arr[0]?.renderOptions?.before?.contentText !== '▎',
      );
      const e2Gutter = Array.from(editor2Decos.values()).find(
        (arr) => arr.length === 4 && arr[0]?.renderOptions?.before?.contentText !== '▎',
      );
      assert.ok(e1Gutter, 'Editor 1 gutter decorations must not be cancelled by cursor movement');
      assert.ok(e2Gutter, 'Editor 2 gutter decorations must not be cancelled by split editor 1');

      provider.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaults to non-intrusive Status Bar + Popup with zero editor decorations so word-wrap is preserved', async () => {
    fs.mkdirSync(TEST_OUTPUT_ROOT, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(TEST_OUTPUT_ROOT, 'unitysense-statusbar-blame-'));
    const filePath = path.join(tmpDir, 'WrapSafe.cs');
    const content = ['line1', 'line2', 'line3', 'line4'].join('\n');
    fs.writeFileSync(filePath, content, 'utf8');

    const origCreateStatusBarItem = vscode.window.createStatusBarItem;
    const origShowQuickPick = vscode.window.showQuickPick;
    const createdItems: Array<{ text: string; tooltip: unknown; command?: string; visible: boolean }> = [];
    let quickPickTitle = '';
    let quickPickItemCount = 0;

    try {
      (vscode.window as unknown as { createStatusBarItem: typeof origCreateStatusBarItem }).createStatusBarItem =
        ((alignment?: vscode.StatusBarAlignment, priority?: number) => {
          const item = origCreateStatusBarItem(alignment, priority) as unknown as {
            text: string;
            tooltip: unknown;
            command?: string;
            visible: boolean;
            show: () => void;
            hide: () => void;
            dispose: () => void;
          };
          createdItems.push(item);
          return item as unknown as vscode.StatusBarItem;
        }) as typeof origCreateStatusBarItem;

      (vscode.window as unknown as { showQuickPick: typeof origShowQuickPick }).showQuickPick = (async (
        items: readonly vscode.QuickPickItem[] | Thenable<readonly vscode.QuickPickItem[]>,
        options?: vscode.QuickPickOptions,
      ) => {
        const resolved = await items;
        quickPickTitle = options?.title ?? '';
        quickPickItemCount = resolved.length;
        return resolved[0];
      }) as unknown as typeof origShowQuickPick;

      const uri = vscode.Uri.file(filePath);
      const doc = vscode.__mock.createTextDocument(uri, content, 'csharp');
      const appliedDecorations = new Map<string, readonly unknown[]>();
      const editor = {
        document: doc,
        selection: new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0)),
        setDecorations: (type: vscode.TextEditorDecorationType, ranges: readonly vscode.Range[] | readonly vscode.DecorationOptions[]) => {
          appliedDecorations.set(type.key, ranges);
        },
      } as unknown as vscode.TextEditor;
      vscode.window.activeTextEditor = editor;

      const provider = new RiderGitBlameProvider(async () => SAMPLE_PORCELAIN);
      const cmds = registerGitBlameCommands(provider);
      await provider.refreshEditor(editor);

      // Zero editor decorations applied by default (no gutter shift, no inline wrap breakage)
      for (const arr of appliedDecorations.values()) {
        assert.equal(arr.length, 0);
      }
      assert.equal(createdItems.length, 1);
      assert.equal(createdItems[0].visible, true);
      assert.equal(createdItems[0].command, 'unitySense.showBlamePopup');
      assert.ok(createdItems[0].text.includes('홍길동'));

      // Moving cursor updates Status Bar to line 3 (UnityBrain Agent)
      editor.selection = new vscode.Selection(new vscode.Position(2, 0), new vscode.Position(2, 0));
      vscode.__mock.emitters.onDidChangeTextEditorSelection.fire({
        textEditor: editor,
        selections: [editor.selection],
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(createdItems[0].text.includes('UnityBrain Agent'));

      // Opening popup shows compact commit details & actions
      await vscode.commands.executeCommand('unitySense.showBlamePopup');
      assert.ok(quickPickTitle.includes('WrapSafe.cs:3'));
      assert.ok(quickPickItemCount >= 3);

      for (const d of cmds) d.dispose();
      provider.dispose();
    } finally {
      (vscode.window as unknown as { createStatusBarItem: typeof origCreateStatusBarItem }).createStatusBarItem =
        origCreateStatusBarItem;
      (vscode.window as unknown as { showQuickPick: typeof origShowQuickPick }).showQuickPick =
        origShowQuickPick;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('truncates long inline commit summaries and takes inline decoration out of horizontal scroll flow', () => {
    const parsed = parseGitBlamePorcelain(SAMPLE_PORCELAIN);
    const shortLine = parsed[2];
    const shortInline = formatBlameInlineText(shortLine, { nowMs: 1763900000 * 1000 });
    assert.ok(shortInline.includes('한글 커밋 메시지 테스트'));
    assert.equal(shortInline.includes('…'), false);

    const longSummary = '    ' + 'Refactor shader variant preprocessor and fix long commit message overflow across editor '.repeat(2);
    const longLine = {
      ...shortLine,
      commit: {
        ...shortLine.commit,
        summary: longSummary,
      },
    };
    const truncatedInline = formatBlameInlineText(longLine, { nowMs: 1763900000 * 1000 });
    assert.ok(truncatedInline.includes('…'));
    assert.ok(measureDisplayWidth(truncatedInline) < measureDisplayWidth(longSummary));

    const capturedOptions: vscode.DecorationRenderOptions[] = [];
    const origCreateDeco = vscode.window.createTextEditorDecorationType;
    (
      vscode.window as unknown as {
        createTextEditorDecorationType: typeof origCreateDeco;
      }
    ).createTextEditorDecorationType = ((options: vscode.DecorationRenderOptions) => {
      capturedOptions.push(options);
      return origCreateDeco(options);
    }) as typeof origCreateDeco;

    try {
      const renderer = new GitBlameDecorationRenderer(new GitBlameConfigReader());
      const inlineOption = capturedOptions.find((opt) => opt.after?.fontStyle === 'italic');
      assert.ok(inlineOption, 'Expected inlineDecorationType options');
      assert.match(inlineOption.after?.textDecoration ?? '', /position:\s*absolute/i);
      assert.match(inlineOption.after?.textDecoration ?? '', /white-space:\s*nowrap/i);

      const hover = renderer.buildHoverMarkdown(longLine);
      assert.equal(hover.value.includes('\n\n    '), false, 'Leading spaces in summary must be trimmed in hover');
      renderer.dispose();
    } finally {
      (
        vscode.window as unknown as {
          createTextEditorDecorationType: typeof origCreateDeco;
        }
      ).createTextEditorDecorationType = origCreateDeco;
    }
  });

  it('excludes embedded Peek View editors (viewColumn === undefined) from left Git Blame gutter decorations', async () => {
    fs.mkdirSync(TEST_OUTPUT_ROOT, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(TEST_OUTPUT_ROOT, 'unitysense-peek-blame-'));
    const filePath = path.join(tmpDir, 'PeekTarget.cs');
    const content = ['line1', 'line2', 'line3', 'line4'].join('\n');
    fs.writeFileSync(filePath, content, 'utf8');

    try {
      vscode.__mock.configStore.set('unitySense.gitBlame.enabled', true);
      vscode.__mock.configStore.set('unitySense.gitBlame.showGutterColumn', true);
      vscode.__mock.configStore.set('unitySense.gitBlame.inlineCurrentLine', true);

      const uri = vscode.Uri.file(filePath);
      const doc = vscode.__mock.createTextDocument(uri, content, 'csharp');

      const mainDecos = new Map<string, readonly unknown[]>();
      const peekDecos = new Map<string, readonly unknown[]>();

      const mainEditor = {
        document: doc,
        viewColumn: 1,
        selection: new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0)),
        setDecorations: (type: vscode.TextEditorDecorationType, ranges: readonly unknown[]) => {
          mainDecos.set(type.key, ranges);
        },
      } as unknown as vscode.TextEditor;

      const peekEditor = {
        document: doc,
        viewColumn: undefined,
        selection: new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0)),
        setDecorations: (type: vscode.TextEditorDecorationType, ranges: readonly unknown[]) => {
          peekDecos.set(type.key, ranges);
        },
      } as unknown as vscode.TextEditor;

      const provider = new RiderGitBlameProvider(async () => SAMPLE_PORCELAIN);
      await provider.refreshEditor(mainEditor);
      await provider.refreshEditor(peekEditor);

      const mainNonEmpty = Array.from(mainDecos.values()).filter((arr) => arr.length > 0);
      assert.ok(mainNonEmpty.length >= 2, 'Main workbench editor should receive left Git Blame decorations');

      const peekNonEmpty = Array.from(peekDecos.values()).filter((arr) => arr.length > 0);
      assert.equal(peekNonEmpty.length, 0, 'Embedded Peek View editor must NOT receive Git Blame decorations');

      provider.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
