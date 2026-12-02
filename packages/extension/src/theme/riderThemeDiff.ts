import {
  buildRiderCSharpSemanticRules,
  buildRiderTextMateRules,
  isManagedTextMateRule,
  isPlainObject,
  type SemanticTokenColorCustomizations,
  type TextMateRule,
  type TokenColorCustomizations,
} from './riderTokenColorPalette.ts';

export interface RiderHighlightingBackup {
  hadSemanticEnabled: boolean;
  previousSemanticEnabled?: boolean;
  previousSemanticRules: Record<string, unknown>;
  managedSemanticKeys: string[];
  hadTokenCustomizations: boolean;
  hadTextMateRules: boolean;
  previousTextMateRules?: TextMateRule[];
  hadCSharpBracketColorization?: boolean;
  previousCSharpBracketColorization?: boolean;
  hadCSharpSemanticHighlighting?: boolean;
  previousCSharpSemanticHighlighting?: boolean | 'configuredByTheme';
}

export interface CSharpLanguageEditorOverrides {
  hadBracket: boolean;
  prevBracket?: boolean;
  hadSemantic: boolean;
  prevSemantic?: boolean | 'configuredByTheme';
}

export interface LegacyV1Backup {
  hadEnabled: boolean;
  previousEnabled?: boolean;
  previousRules: Record<string, unknown>;
  managedKeys: string[];
}

export function convertLegacyV1Backup(legacy: LegacyV1Backup): RiderHighlightingBackup {
  return {
    hadSemanticEnabled: legacy.hadEnabled,
    previousSemanticEnabled: legacy.previousEnabled,
    previousSemanticRules: legacy.previousRules,
    managedSemanticKeys: legacy.managedKeys,
    hadTokenCustomizations: false,
    hadTextMateRules: false,
  };
}

export function computeApplyOverlayPlan(params: {
  distinguishStructs: boolean;
  currentSemantic: SemanticTokenColorCustomizations;
  hadTokenCustomizations: boolean;
  currentToken: TokenColorCustomizations;
  csharpOverrides: CSharpLanguageEditorOverrides;
  existingBackup?: RiderHighlightingBackup;
}): {
  backupToSave?: RiderHighlightingBackup;
  nextSemantic: SemanticTokenColorCustomizations;
  nextToken: TokenColorCustomizations;
} {
  const {
    distinguishStructs,
    currentSemantic,
    hadTokenCustomizations,
    currentToken,
    csharpOverrides,
    existingBackup,
  } = params;
  const currentSemanticRules: Record<string, unknown> = isPlainObject(currentSemantic.rules)
    ? { ...currentSemantic.rules }
    : {};
  const targetSemanticRules = buildRiderCSharpSemanticRules(distinguishStructs);
  const managedSemanticKeys = Object.keys(targetSemanticRules);
  const existingUserTextMateRules = (currentToken.textMateRules ?? []).filter(
    (r) => !isManagedTextMateRule(r),
  );
  const targetTextMateRules = buildRiderTextMateRules(distinguishStructs);

  let backupToSave: RiderHighlightingBackup | undefined;
  if (!existingBackup) {
    const previousSemanticRules: Record<string, unknown> = {};
    for (const key of managedSemanticKeys) {
      if (Object.prototype.hasOwnProperty.call(currentSemanticRules, key)) {
        previousSemanticRules[key] = currentSemanticRules[key];
      }
    }
    backupToSave = {
      hadSemanticEnabled: Object.prototype.hasOwnProperty.call(currentSemantic, 'enabled'),
      previousSemanticEnabled: currentSemantic.enabled,
      previousSemanticRules,
      managedSemanticKeys,
      hadTokenCustomizations,
      hadTextMateRules: Array.isArray(currentToken.textMateRules),
      previousTextMateRules: Array.isArray(currentToken.textMateRules)
        ? [...existingUserTextMateRules]
        : undefined,
      hadCSharpBracketColorization: csharpOverrides.hadBracket,
      previousCSharpBracketColorization: csharpOverrides.prevBracket,
      hadCSharpSemanticHighlighting: csharpOverrides.hadSemantic,
      previousCSharpSemanticHighlighting: csharpOverrides.prevSemantic,
    };
  } else {
    const mergedKeys = Array.from(
      new Set([...existingBackup.managedSemanticKeys, ...managedSemanticKeys]),
    );
    const nextPreviousRules = { ...existingBackup.previousSemanticRules };
    for (const key of managedSemanticKeys) {
      if (
        !existingBackup.managedSemanticKeys.includes(key) &&
        Object.prototype.hasOwnProperty.call(currentSemanticRules, key)
      ) {
        nextPreviousRules[key] = currentSemanticRules[key];
      }
    }
    const needsBracketBackupInit = existingBackup.hadCSharpBracketColorization === undefined;
    if (mergedKeys.length !== existingBackup.managedSemanticKeys.length || needsBracketBackupInit) {
      backupToSave = {
        ...existingBackup,
        previousSemanticRules: nextPreviousRules,
        managedSemanticKeys: mergedKeys,
        hadCSharpBracketColorization:
          existingBackup.hadCSharpBracketColorization ?? csharpOverrides.hadBracket,
        previousCSharpBracketColorization:
          existingBackup.hadCSharpBracketColorization !== undefined
            ? existingBackup.previousCSharpBracketColorization
            : csharpOverrides.prevBracket,
        hadCSharpSemanticHighlighting:
          existingBackup.hadCSharpSemanticHighlighting ?? csharpOverrides.hadSemantic,
        previousCSharpSemanticHighlighting:
          existingBackup.hadCSharpSemanticHighlighting !== undefined
            ? existingBackup.previousCSharpSemanticHighlighting
            : csharpOverrides.prevSemantic,
      };
    }
  }

  if (
    currentSemanticRules['excludedCode:csharp'] === '#6E7681' &&
    !Object.prototype.hasOwnProperty.call(existingBackup?.previousSemanticRules ?? {}, 'excludedCode:csharp')
  ) {
    delete currentSemanticRules['excludedCode:csharp'];
  }

  return {
    backupToSave,
    nextSemantic: {
      ...currentSemantic,
      enabled: true,
      rules: { ...currentSemanticRules, ...targetSemanticRules },
    },
    nextToken: {
      ...currentToken,
      textMateRules: [...existingUserTextMateRules, ...targetTextMateRules],
    },
  };
}

export function computeRemoveOverlayPlan(params: {
  backup: RiderHighlightingBackup;
  currentSemantic: SemanticTokenColorCustomizations;
  currentToken: TokenColorCustomizations;
}): {
  nextSemantic: SemanticTokenColorCustomizations | undefined;
  nextToken: TokenColorCustomizations | undefined;
  restoredBracket: boolean | undefined;
  restoredSemantic: boolean | 'configuredByTheme' | undefined;
} {
  const { backup, currentSemantic, currentToken } = params;
  const nextSemantic: SemanticTokenColorCustomizations = { ...currentSemantic };
  const nextSemanticRules: Record<string, unknown> = isPlainObject(currentSemantic.rules)
    ? { ...currentSemantic.rules }
    : {};

  for (const key of backup.managedSemanticKeys) {
    if (Object.prototype.hasOwnProperty.call(backup.previousSemanticRules, key)) {
      nextSemanticRules[key] = backup.previousSemanticRules[key];
    } else {
      delete nextSemanticRules[key];
    }
  }

  if (Object.keys(nextSemanticRules).length > 0) {
    nextSemantic.rules = nextSemanticRules;
  } else {
    delete nextSemantic.rules;
  }

  if (backup.hadSemanticEnabled) {
    nextSemantic.enabled = backup.previousSemanticEnabled;
  } else {
    delete nextSemantic.enabled;
  }

  const nextToken: TokenColorCustomizations = { ...currentToken };
  const remainingTextMateRules = (currentToken.textMateRules ?? []).filter(
    (r) => !isManagedTextMateRule(r),
  );
  if (remainingTextMateRules.length > 0 || backup.hadTextMateRules) {
    nextToken.textMateRules = remainingTextMateRules;
  } else {
    delete nextToken.textMateRules;
  }

  return {
    nextSemantic: Object.keys(nextSemantic).length > 0 ? nextSemantic : undefined,
    nextToken: Object.keys(nextToken).length > 0 ? nextToken : undefined,
    restoredBracket: backup.hadCSharpBracketColorization
      ? backup.previousCSharpBracketColorization
      : undefined,
    restoredSemantic: backup.hadCSharpSemanticHighlighting
      ? backup.previousCSharpSemanticHighlighting
      : undefined,
  };
}
