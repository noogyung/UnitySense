export interface SemanticTokenColorCustomizations {
  enabled?: boolean;
  rules?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface TextMateRule {
  name?: string;
  scope: string | string[];
  settings: {
    foreground?: string;
    fontStyle?: string;
  };
}

export interface TokenColorCustomizations {
  textMateRules?: TextMateRule[];
  [key: string]: unknown;
}

export const MANAGED_RULE_PREFIX = '[UnitySense Rider Dark]';
export const RIDER_STRUCT_DISTINCT_COLOR = '#E1BFFF';

/**
 * Complete C# + Unity ShaderLab/HLSL TextMate token rules faithfully matching
 * JetBrains Rider Dark without modifying any workbench or editor background colors.
 * Rule order is significant: more specific operator-expression keywords appear after
 * general operators so `=>` / `:` / `{}` stay `#BDBDBD` while `new` / `typeof` / `is` are `#6C95EB`.
 */
export const RIDER_DARK_TEXTMATE_RULES: readonly TextMateRule[] = Object.freeze([
  {
    name: `${MANAGED_RULE_PREFIX} C# & Shader Keywords`,
    scope: [
      'keyword.cs',
      'keyword.other.cs',
      'keyword.control.cs',
      'keyword.control.flow.cs',
      'keyword.control.loop.cs',
      'keyword.control.conditional.cs',
      'keyword.control.try.cs',
      'keyword.type.cs',
      'storage.type.cs',
      'storage.modifier.cs',
      'variable.language.this.cs',
      'variable.language.base.cs',
      'constant.language.null.cs',
      'constant.language.boolean.cs',
      'keyword.preprocessor.cs',
      'punctuation.separator.hash.cs',
      'punctuation.definition.interpolation.begin.cs',
      'punctuation.definition.interpolation.end.cs',
      'keyword.control.shaderlab',
      'keyword.other.shaderlab',
      'keyword.control.hlsl',
      'keyword.control.directive.hlsl',
      'keyword.control.directive.include.hlsl',
      'keyword.control.directive.pragma.hlsl',
      'meta.preprocessor.include.hlsl',
      'meta.preprocessor.pragma.hlsl',
      'constant.other.pragma-argument.hlsl',
      'storage.type.hlsl',
      'storage.modifier.hlsl',
      'storage.modifier.attribute.shaderlab',
      'constant.language.boolean.hlsl',
      'constant.language.shaderlab.option',
      'constant.language.unity.matrix',
      'source.cs keyword',
      'source.cs storage.type',
      'source.cs storage.modifier',
      'source.cs constant.language.boolean',
      'source.cs variable.language.this',
      'source.cs constant.language',
    ],
    settings: { foreground: '#6C95EB' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Classes, Structs & Namespaces`,
    scope: [
      'entity.name.type.cs',
      'entity.name.type.class.cs',
      'entity.name.type.struct.cs',
      'entity.name.type.record.cs',
      'entity.name.type.delegate.cs',
      'entity.name.type.namespace.cs',
      'storage.type.generic.cs',
      'storage.type.object.array.cs',
      'support.type.cs',
      'support.class.cs',
      'support.type.primitive.cs',
      'support.type.exception.cs',
      'entity.name.function.preprocessor.cs',
      'entity.name.function.preprocessor.hlsl',
      'entity.name.type.shaderlab',
      'entity.name.type.struct.unity',
      'support.type.hlsl',
      'support.type.shaderlab.property',
      'source.cs entity.name.type',
      'source.cs entity.name.type.namespace',
      'source.cs entity.name.type.class',
      'source.cs entity.name.type.struct',
      'source.cs support.type',
      'source.cs support.type.primitive',
      'source.cs support.class',
      'source.cs support.type.exception',
    ],
    settings: { foreground: '#C191FF' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Interfaces, Enums & Type Parameters`,
    scope: [
      'entity.name.type.interface.cs',
      'entity.name.type.enum.cs',
      'entity.name.type.type-parameter.cs',
      'source.cs entity.name.type.interface',
      'source.cs entity.name.type.enum',
    ],
    settings: { foreground: '#E1BFFF' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Fields, Properties & Constants`,
    scope: [
      'entity.name.variable.field.cs',
      'entity.name.variable.property.cs',
      'entity.name.variable.enum-member.cs',
      'entity.name.variable.event.cs',
      'variable.other.object.property.cs',
      'variable.other.enummember.cs',
      'variable.other.constant.cs',
      'support.variable.semantic.hlsl',
      'variable.other.property.shaderlab',
      'variable.other.property.unity',
      'source.cs entity.name.variable.enum-member',
      'source.cs entity.name.variable.field',
      'source.cs entity.name.variable.property',
      'source.cs variable.other.object.property',
      'source.cs variable.other.enummember',
    ],
    settings: { foreground: '#65C3CC' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Methods & Functions`,
    scope: [
      'entity.name.function.cs',
      'support.function.cs',
      'entity.name.function.hlsl',
      'support.function.hlsl',
      'support.function.intrinsic.hlsl',
      'support.function.macro.unity',
      'source.cs entity.name.function',
      'source.cs support.function',
    ],
    settings: { foreground: '#3ACC9B' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Parameters, Locals & Identifiers`,
    scope: [
      'variable.parameter.cs',
      'entity.name.variable.parameter.cs',
      'entity.name.variable.local.cs',
      'entity.name.variable.range-variable.cs',
      'entity.name.variable.tuple-element.cs',
      'variable.other.readwrite.cs',
      'variable.other.object.cs',
      'source.cs variable.parameter',
      'source.cs entity.name.variable.local',
    ],
    settings: { foreground: '#D0D0D0' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Operators, Arrows & Punctuation`,
    scope: [
      'keyword.operator.cs',
      'keyword.operator.arrow.cs',
      'keyword.operator.hlsl',
      'keyword.operator.shaderlab',
      'punctuation.cs',
      'punctuation.accessor.cs',
      'punctuation.separator.colon.cs',
      'punctuation.separator.comma.cs',
      'punctuation.terminator.statement.cs',
      'punctuation.curlybrace.open.cs',
      'punctuation.curlybrace.close.cs',
      'punctuation.parenthesis.open.cs',
      'punctuation.parenthesis.close.cs',
      'punctuation.squarebracket.open.cs',
      'punctuation.squarebracket.close.cs',
      'punctuation.definition.typeparameters.begin.cs',
      'punctuation.definition.typeparameters.end.cs',
      'source.cs keyword.operator',
      'source.cs punctuation.parenthesis.open',
      'source.cs punctuation.parenthesis.close',
      'source.cs punctuation.terminator.statement',
    ],
    settings: { foreground: '#BDBDBD' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Operator Keywords (new, typeof, nameof, is, as, await)`,
    scope: [
      'keyword.operator.expression.new.cs',
      'keyword.operator.expression.typeof.cs',
      'keyword.operator.expression.sizeof.cs',
      'keyword.operator.expression.nameof.cs',
      'keyword.operator.expression.is.cs',
      'keyword.operator.expression.as.cs',
      'keyword.operator.expression.await.cs',
      'keyword.operator.expression.default.cs',
      'keyword.operator.expression.stackalloc.cs',
      'keyword.operator.expression.checked.cs',
      'keyword.operator.expression.unchecked.cs',
      'keyword.operator.expression.when.cs',
      'keyword.operator.expression.with.cs',
      'keyword.operator.expression.switch.cs',
      'source.cs keyword.operator.expression.await',
      'source.cs keyword.operator.expression.new',
      'source.cs keyword.operator.expression.typeof',
      'source.cs keyword.operator.expression.sizeof',
      'source.cs keyword.operator.expression.nameof',
      'source.cs keyword.operator.expression.is',
      'source.cs keyword.operator.expression.as',
      'source.cs keyword.operator.expression.default',
    ],
    settings: { foreground: '#6C95EB' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Strings & Escapes`,
    scope: [
      'string.quoted.double.cs',
      'string.quoted.single.cs',
      'string.interpolated.cs',
      'punctuation.definition.string.begin.cs',
      'punctuation.definition.string.end.cs',
      'string.quoted.double.shaderlab',
      'string.quoted.double.hlsl',
      'string.quoted.other.include.hlsl',
    ],
    settings: { foreground: '#C9A26D' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} String Escape Sequences`,
    scope: [
      'constant.character.escape.cs',
      'constant.character.escape.shaderlab',
      'constant.character.escape.hlsl',
    ],
    settings: { foreground: '#E1BFFF' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Numbers`,
    scope: [
      'constant.numeric.cs',
      'constant.numeric.hlsl',
      'constant.numeric.hex.hlsl',
      'constant.numeric.float.hlsl',
      'constant.numeric.shaderlab',
    ],
    settings: { foreground: '#ED94C0' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} Comments & Documentation`,
    scope: [
      'comment.cs',
      'comment.line.double-slash.cs',
      'comment.block.cs',
      'comment.documentation.cs',
      'comment.line.documentation.cs',
      'comment.block.documentation.cs',
      'punctuation.definition.comment.cs',
      'comment.line.double-slash.shaderlab',
      'comment.block.shaderlab',
      'comment.line.double-slash.hlsl',
      'comment.block.hlsl',
      // Ensure C# comments keep Rider Green (#85C46C) during TextMate fallback while switching files
      'source.cs comment',
      'source.cs comment.line',
      'source.cs comment.line.double-slash',
      'source.cs comment.line.documentation',
      'source.cs comment.block',
      'source.cs comment.documentation',
      'source.cs comment.block.documentation',
      'source.cs punctuation.definition.comment',
    ],
    settings: { foreground: '#85C46C' },
  },
  {
    name: `${MANAGED_RULE_PREFIX} XML Doc Comment Tags`,
    scope: [
      'comment.block.documentation.cs entity.name.tag',
      'comment.block.documentation.cs punctuation.definition.tag',
      'comment.block.documentation.cs entity.other.attribute-name',
      'source.cs comment.block.documentation entity.name.tag',
      'source.cs comment.block.documentation punctuation.definition.tag',
    ],
    settings: { foreground: '#569E45' },
  },
]);

export const RIDER_CSHARP_BASE_RULES: Readonly<Record<string, string>> = Object.freeze({
  'keyword:csharp': '#6C95EB',
  'controlKeyword:csharp': '#6C95EB',
  'keywordControl:csharp': '#6C95EB',
  'plainKeyword:csharp': '#6C95EB',
  'modifier:csharp': '#6C95EB',
  'preprocessorKeyword:csharp': '#6C95EB',
  'namespace:csharp': '#C191FF',
  'type:csharp': '#C191FF',
  'class:csharp': '#C191FF',
  'recordClass:csharp': '#C191FF',
  'struct:csharp': '#C191FF',
  'recordStruct:csharp': '#C191FF',
  'delegate:csharp': '#C191FF',
  'preprocessorText:csharp': '#C191FF',
  'macro:csharp': '#C191FF',
  'interface:csharp': '#E1BFFF',
  'enum:csharp': '#E1BFFF',
  'typeParameter:csharp': '#E1BFFF',
  'razorTransition:csharp': '#E1BFFF',
  'method:csharp': '#3ACC9B',
  'extensionMethod:csharp': '#3ACC9B',
  'function:csharp': '#3ACC9B',
  'field:csharp': '#65C3CC',
  'property:csharp': '#65C3CC',
  'enumMember:csharp': '#65C3CC',
  'event:csharp': '#65C3CC',
  'constant:csharp': '#65C3CC',
  'parameter:csharp': '#D0D0D0',
  'variable:csharp': '#D0D0D0',
  'label:csharp': '#D0D0D0',
  'operator:csharp': '#BDBDBD',
  'operatorOverloaded:csharp': '#3ACC9B',
  'punctuation:csharp': '#BDBDBD',
  'string:csharp': '#C9A26D',
  'stringVerbatim:csharp': '#C9A26D',
  'stringEscapeCharacter:csharp': '#E1BFFF',
  'regexp:csharp': '#E1BFFF',
  'number:csharp': '#ED94C0',
  'comment:csharp': '#85C46C',
  'xmlDocCommentText:csharp': '#85C46C',
  'xmlDocCommentComment:csharp': '#85C46C',
  'xmlDocCommentDelimiter:csharp': '#569E45',
  'xmlDocCommentName:csharp': '#569E45',
  'xmlDocCommentAttributeName:csharp': '#85C46C',
  'xmlDocCommentAttributeQuotes:csharp': '#C9A26D',
  'xmlDocCommentAttributeValue:csharp': '#C9A26D',
  'xmlDocCommentCDataSection:csharp': '#85C46C',
  'xmlDocCommentEntityReference:csharp': '#85C46C',
  'xmlDocCommentProcessingInstruction:csharp': '#569E45',
  'excludedCode:csharp': '#6E7681',
});

export function buildRiderCSharpSemanticRules(distinguishStructs: boolean): Record<string, string> {
  const structColor = distinguishStructs
    ? RIDER_STRUCT_DISTINCT_COLOR
    : RIDER_CSHARP_BASE_RULES['struct:csharp'];
  return {
    ...RIDER_CSHARP_BASE_RULES,
    'struct:csharp': structColor,
    'recordStruct:csharp': structColor,
  };
}

export function buildRiderTextMateRules(distinguishStructs: boolean): TextMateRule[] {
  const rules: TextMateRule[] = RIDER_DARK_TEXTMATE_RULES.map((rule) => {
    if (distinguishStructs && rule.name === `${MANAGED_RULE_PREFIX} Classes, Structs & Namespaces`) {
      const scopes = Array.isArray(rule.scope) ? rule.scope : [rule.scope];
      return {
        ...rule,
        scope: scopes.filter(
          (s) =>
            s !== 'entity.name.type.struct.cs' &&
            s !== 'entity.name.type.struct.unity' &&
            s !== 'source.cs entity.name.type.struct',
        ),
        settings: { ...rule.settings },
      };
    }
    return {
      ...rule,
      scope: Array.isArray(rule.scope) ? [...rule.scope] : rule.scope,
      settings: { ...rule.settings },
    };
  });

  if (distinguishStructs) {
    rules.push({
      name: `${MANAGED_RULE_PREFIX} Distinguished Structs`,
      scope: [
        'entity.name.type.struct.cs',
        'entity.name.type.struct.unity',
        'source.cs entity.name.type.struct',
      ],
      settings: { foreground: RIDER_STRUCT_DISTINCT_COLOR },
    });
  }
  return rules;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isManagedTextMateRule(rule: TextMateRule): boolean {
  return typeof rule?.name === 'string' && rule.name.startsWith(MANAGED_RULE_PREFIX);
}
