import type { CSharpDiagnosticContext, PureDiagnostic } from './csharpDiagnosticTypes.ts';
import {
  collectUnityBurstDiagnostics,
  collectUnitySerializationAndSceneDiagnostics,
} from './unityBurstAndSerializationRules.ts';
import { collectUnityPerformanceDiagnostics } from './unityPerformanceRules.ts';

export interface CSharpDiagnosticRule {
  readonly id: string;
  run(ctx: CSharpDiagnosticContext): PureDiagnostic[] | Promise<PureDiagnostic[]>;
}

export const DEFAULT_CSHARP_DIAGNOSTIC_RULES: readonly CSharpDiagnosticRule[] = [
  { id: 'unity-performance', run: collectUnityPerformanceDiagnostics },
  { id: 'unity-serialization-scene', run: collectUnitySerializationAndSceneDiagnostics },
  { id: 'unity-burst', run: collectUnityBurstDiagnostics },
];

export async function runCSharpDiagnosticPipeline(
  ctx: CSharpDiagnosticContext,
  rules: readonly CSharpDiagnosticRule[] = DEFAULT_CSHARP_DIAGNOSTIC_RULES,
): Promise<PureDiagnostic[]> {
  const results: PureDiagnostic[] = [];
  for (const rule of rules) {
    const diags = await rule.run(ctx);
    results.push(...diags);
  }
  return results;
}
