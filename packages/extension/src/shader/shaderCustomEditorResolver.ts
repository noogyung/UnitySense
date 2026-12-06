export {
  type CustomEditorDefinitionLocation,
  type CustomEditorDirective,
  type CustomEditorResolution,
  invalidateCustomEditorCache,
  isBuiltInCompiledShaderGui,
} from '../../../unity-core/src/shader/customEditor/customEditorCache.ts';
export {
  resolveCustomEditorDefinition,
  resolveCustomEditorProperties,
} from '../../../unity-core/src/shader/customEditor/customEditorMatcher.ts';
export {
  extractCustomEditorDirectives,
  extractCustomEditorNames,
  findCustomEditorAtPosition,
} from '../../../unity-core/src/shader/customEditor/customEditorScanner.ts';
