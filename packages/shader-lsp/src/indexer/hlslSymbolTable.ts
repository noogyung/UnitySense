import type { HlslSymbolEntry } from '../../../extension/src/contracts/index.ts';
import {
  findStructFieldInFiles,
  findSymbolsByNameInFiles,
  inferVariableTypeAtLineInFile,
  type ParsedHlslFile,
} from './hlslScopeResolver.ts';

export {
  findBlockIndexAtLine,
  isLineVisibleInPass,
  type HlslIncludeDirective,
  type LocalVarDeclaration,
  type ParsedHlslFile,
  type ScopedStructFieldGroup,
} from './hlslScopeResolver.ts';
export { parseHlslSymbols } from './hlslDeclarationParser.ts';

export class HlslSymbolTable {
  private readonly files = new Map<string, ParsedHlslFile>();

  public setFile(parsed: ParsedHlslFile): void {
    this.files.set(parsed.filePath, parsed);
  }

  public getFile(filePath: string): ParsedHlslFile | undefined {
    return this.files.get(filePath);
  }

  public findSymbolsByName(name: string): HlslSymbolEntry[] {
    return findSymbolsByNameInFiles(this.files.values(), name);
  }

  public findStructField(structName: string, fieldName: string): HlslSymbolEntry[] {
    return findStructFieldInFiles(this.files.values(), structName, fieldName);
  }

  public inferVariableTypeAtLine(filePath: string, varName: string, line: number): string | null {
    return inferVariableTypeAtLineInFile(this.files.get(filePath), varName, line);
  }
}
