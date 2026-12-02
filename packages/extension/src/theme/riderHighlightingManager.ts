import * as vscode from 'vscode';
import {
  buildRiderCSharpSemanticRules,
  buildRiderTextMateRules,
  isPlainObject,
  RIDER_CSHARP_BASE_RULES,
  RIDER_DARK_TEXTMATE_RULES,
  RIDER_STRUCT_DISTINCT_COLOR,
  type SemanticTokenColorCustomizations,
  type TextMateRule,
  type TokenColorCustomizations,
} from './riderTokenColorPalette.ts';
import {
  computeApplyOverlayPlan,
  computeRemoveOverlayPlan,
  convertLegacyV1Backup,
  type CSharpLanguageEditorOverrides,
  type LegacyV1Backup,
  type RiderHighlightingBackup,
} from './riderThemeDiff.ts';

export type {
  SemanticTokenColorCustomizations,
  TextMateRule,
  TokenColorCustomizations,
};
export {
  RIDER_STRUCT_DISTINCT_COLOR,
  RIDER_DARK_TEXTMATE_RULES,
  RIDER_CSHARP_BASE_RULES,
  buildRiderCSharpSemanticRules,
  buildRiderTextMateRules,
};

const BACKUP_STATE_KEY = 'unitySense.riderHighlighting.backup.v3';
const V2_BACKUP_STATE_KEY = 'unitySense.riderHighlighting.backup.v2';
const LEGACY_BACKUP_STATE_KEY = 'unitySense.riderHighlighting.backup.v1';
const MIGRATED_V113_KEY = 'unitySense.riderHighlighting.migratedV113';

export class RiderHighlightingManager implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly state?: vscode.Memento;
  private memoryBackup: RiderHighlightingBackup | undefined;
  private updating = false;
  private pendingSync = false;

  constructor(context?: vscode.ExtensionContext) {
    this.state = context?.globalState;
  }

  public async initialize(): Promise<void> {
    await this.migrateLegacySettingsIfNeeded();

    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('unitySense.csharp.riderHighlighting.enabled') ||
          e.affectsConfiguration('unitySense.csharp.riderHighlighting.distinguishStructs')
        ) {
          void this.syncFromConfig().catch(() => {});
        }
      }),
    );

    const winWithTheme = vscode.window as unknown as {
      onDidChangeActiveColorTheme?: (cb: () => void) => vscode.Disposable;
    };
    if (typeof winWithTheme.onDidChangeActiveColorTheme === 'function') {
      this.disposables.push(
        winWithTheme.onDidChangeActiveColorTheme(() => {
          void this.syncFromConfig().catch(() => {});
        }),
      );
    }

    await this.syncFromConfig();
  }

  private async migrateLegacySettingsIfNeeded(): Promise<void> {
    if (!this.state) return;
    if (this.state.get<boolean>(MIGRATED_V113_KEY)) return;

    const unityCfg = vscode.workspace.getConfiguration('unitySense');
    const inspected = unityCfg.inspect?.<boolean>('csharp.riderHighlighting.distinguishStructs');
    if (inspected?.globalValue === true) {
      await unityCfg.update(
        'csharp.riderHighlighting.distinguishStructs',
        undefined,
        vscode.ConfigurationTarget.Global,
      );
    }
    await this.state.update(MIGRATED_V113_KEY, true);
  }

  public isEnabled(): boolean {
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('csharp.riderHighlighting.enabled', false);
  }

  public shouldDistinguishStructs(): boolean {
    return vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('csharp.riderHighlighting.distinguishStructs', false);
  }

  public async toggle(): Promise<boolean> {
    const next = !this.isEnabled();
    const unityCfg = vscode.workspace.getConfiguration('unitySense');
    await unityCfg.update('csharp.riderHighlighting.enabled', next, vscode.ConfigurationTarget.Global);
    await this.syncFromConfig();
    return next;
  }

  public async syncFromConfig(): Promise<void> {
    if (this.updating) {
      this.pendingSync = true;
      return;
    }
    this.updating = true;
    try {
      do {
        this.pendingSync = false;
        if (this.isEnabled() && !this.isActiveLightTheme()) {
          await this.applyOverlay(this.shouldDistinguishStructs());
        } else {
          await this.removeOverlayIfApplied();
        }
      } while (this.pendingSync);
    } finally {
      this.updating = false;
    }
  }

  private getBackup(): RiderHighlightingBackup | undefined {
    if (!this.state) return this.memoryBackup;
    const v3 = this.state.get<RiderHighlightingBackup>(BACKUP_STATE_KEY);
    if (v3) return v3;
    const v2 = this.state.get<RiderHighlightingBackup>(V2_BACKUP_STATE_KEY);
    if (v2) return v2;
    const legacy = this.state.get<LegacyV1Backup>(LEGACY_BACKUP_STATE_KEY);
    return legacy ? convertLegacyV1Backup(legacy) : undefined;
  }

  private async setBackup(backup: RiderHighlightingBackup | undefined): Promise<void> {
    this.memoryBackup = backup;
    if (this.state) {
      await this.state.update(BACKUP_STATE_KEY, backup);
      if (backup === undefined) {
        await this.state.update(V2_BACKUP_STATE_KEY, undefined);
        await this.state.update(LEGACY_BACKUP_STATE_KEY, undefined);
      }
    }
  }

  private readGlobalSemanticCustomizations(): SemanticTokenColorCustomizations {
    const editorCfg = vscode.workspace.getConfiguration('editor');
    const inspected = editorCfg.inspect?.<SemanticTokenColorCustomizations>('semanticTokenColorCustomizations');
    const raw = inspected?.globalValue;
    if (isPlainObject(raw)) {
      return {
        ...raw,
        rules: isPlainObject(raw.rules) ? { ...raw.rules } : undefined,
      };
    }
    return {};
  }

  private readGlobalTokenCustomizations(): { exists: boolean; value: TokenColorCustomizations } {
    const editorCfg = vscode.workspace.getConfiguration('editor');
    const inspected = editorCfg.inspect?.<TokenColorCustomizations>('tokenColorCustomizations');
    const raw = inspected?.globalValue;
    if (isPlainObject(raw)) {
      return {
        exists: true,
        value: {
          ...raw,
          textMateRules: Array.isArray(raw.textMateRules) ? [...raw.textMateRules] : undefined,
        },
      };
    }
    return { exists: false, value: {} };
  }

  private readCSharpLanguageEditorOverrides(): CSharpLanguageEditorOverrides {
    const csharpEditorCfg = vscode.workspace.getConfiguration('editor', { languageId: 'csharp' });
    const bracketInspected = csharpEditorCfg.inspect?.<boolean>('bracketPairColorization.enabled');
    const semanticInspected = csharpEditorCfg.inspect?.<boolean | 'configuredByTheme'>(
      'semanticHighlighting.enabled',
    );
    return {
      hadBracket: bracketInspected?.globalLanguageValue !== undefined,
      prevBracket: bracketInspected?.globalLanguageValue,
      hadSemantic: semanticInspected?.globalLanguageValue !== undefined,
      prevSemantic: semanticInspected?.globalLanguageValue,
    };
  }

  private async writeGlobalSemanticCustomizations(
    value: SemanticTokenColorCustomizations | undefined,
  ): Promise<void> {
    const editorCfg = vscode.workspace.getConfiguration('editor');
    await editorCfg.update('semanticTokenColorCustomizations', value, vscode.ConfigurationTarget.Global);
  }

  private async writeGlobalTokenCustomizations(
    value: TokenColorCustomizations | undefined,
  ): Promise<void> {
    const editorCfg = vscode.workspace.getConfiguration('editor');
    await editorCfg.update('tokenColorCustomizations', value, vscode.ConfigurationTarget.Global);
  }

  private async writeCSharpLanguageEditorOverrides(
    bracketPairEnabled: boolean | undefined,
    semanticHighlightingEnabled: boolean | 'configuredByTheme' | undefined,
  ): Promise<void> {
    const csharpEditorCfg = vscode.workspace.getConfiguration('editor', { languageId: 'csharp' });
    await csharpEditorCfg.update(
      'bracketPairColorization.enabled',
      bracketPairEnabled,
      vscode.ConfigurationTarget.Global,
      true,
    );
    await csharpEditorCfg.update(
      'semanticHighlighting.enabled',
      semanticHighlightingEnabled,
      vscode.ConfigurationTarget.Global,
      true,
    );
  }

  public isLightThemeSuspended(): boolean {
    return this.isActiveLightTheme();
  }

  private isActiveLightTheme(): boolean {
    const kind = (vscode.window as unknown as { activeColorTheme?: { kind?: vscode.ColorThemeKind } })
      .activeColorTheme?.kind;
    const lightKind = vscode.ColorThemeKind?.Light ?? 1;
    const hcLightKind = vscode.ColorThemeKind?.HighContrastLight ?? 4;
    return kind === lightKind || kind === hcLightKind;
  }

  private async applyOverlay(distinguishStructs: boolean): Promise<void> {
    const currentSemantic = this.readGlobalSemanticCustomizations();
    const { exists: hadTokenCustomizations, value: currentToken } = this.readGlobalTokenCustomizations();
    const csharpOverrides = this.readCSharpLanguageEditorOverrides();
    const existingBackup = this.getBackup();

    const plan = computeApplyOverlayPlan({
      distinguishStructs,
      currentSemantic,
      hadTokenCustomizations,
      currentToken,
      csharpOverrides,
      existingBackup,
    });

    if (plan.backupToSave) {
      await this.setBackup(plan.backupToSave);
    }

    await this.writeGlobalSemanticCustomizations(plan.nextSemantic);
    await this.writeGlobalTokenCustomizations(plan.nextToken);
    await this.writeCSharpLanguageEditorOverrides(false, true);
  }

  private async removeOverlayIfApplied(): Promise<void> {
    const backup = this.getBackup();
    if (!backup) {
      return;
    }

    const currentSemantic = this.readGlobalSemanticCustomizations();
    const { value: currentToken } = this.readGlobalTokenCustomizations();
    const plan = computeRemoveOverlayPlan({
      backup,
      currentSemantic,
      currentToken,
    });

    await this.writeGlobalSemanticCustomizations(plan.nextSemantic);
    await this.writeGlobalTokenCustomizations(plan.nextToken);
    await this.writeCSharpLanguageEditorOverrides(plan.restoredBracket, plan.restoredSemantic);
    await this.setBackup(undefined);
  }

  public dispose(): void {
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}

export function registerToggleRiderHighlightingCommand(manager: RiderHighlightingManager): vscode.Disposable {
  return vscode.commands.registerCommand('unitySense.toggleRiderHighlighting', async () => {
    const enabled = await manager.toggle();
    const message = !enabled
      ? '[UnitySense] JetBrains Rider Dark 코드 하이라이팅이 비활성화되고 기존 설정으로 복원되었습니다.'
      : manager.isLightThemeSuspended()
        ? '[UnitySense] Rider Dark 하이라이팅 설정이 켜졌으나, 현재 Light 테마 사용 중이므로 Dark 테마 전환 시 자동 적용됩니다.'
        : '[UnitySense] JetBrains Rider Dark 코드 하이라이팅이 활성화되었습니다. (배경·UI 테마 유지)';
    void vscode.window.showInformationMessage(message);
    return enabled;
  });
}
