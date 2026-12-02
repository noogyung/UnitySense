using System;
using System.Collections.Generic;

namespace UnityBrain.Daemon.Indexing;

public static partial class UnityYamlStreamParser
{
    private static bool TryParseDocumentHeader(ReadOnlySpan<char> line, out int classId, out string fileId)
    {
        classId = -1;
        fileId = string.Empty;
        ReadOnlySpan<char> rest = line.Slice("--- !u!".Length);
        int ampIdx = rest.IndexOf('&');
        if (ampIdx <= 0) return false;

        ReadOnlySpan<char> classSpan = rest.Slice(0, ampIdx).Trim();
        if (!int.TryParse(classSpan, out classId)) return false;

        ReadOnlySpan<char> idSpan = rest.Slice(ampIdx + 1).Trim();
        int spaceIdx = idSpan.IndexOf(' ');
        if (spaceIdx > 0)
        {
            idSpan = idSpan.Slice(0, spaceIdx);
        }

        fileId = idSpan.ToString();
        return fileId.Length > 0;
    }

    private static int CountLeadingSpaces(ReadOnlySpan<char> span)
    {
        int i = 0;
        while (i < span.Length && span[i] == ' ')
        {
            i++;
        }
        return i;
    }

    private static bool TrySplitKeyValue(ReadOnlySpan<char> trimmed, out ReadOnlySpan<char> key, out ReadOnlySpan<char> value)
    {
        int colonIdx = trimmed.IndexOf(':');
        if (colonIdx <= 0)
        {
            key = default;
            value = default;
            return false;
        }

        key = trimmed.Slice(0, colonIdx).TrimEnd();
        value = colonIdx + 1 < trimmed.Length ? trimmed.Slice(colonIdx + 1).Trim() : ReadOnlySpan<char>.Empty;
        return true;
    }

    private static bool TryExtractFieldFromFlowMap(ReadOnlySpan<char> val, string fieldName, out string result)
    {
        result = string.Empty;
        if (val.Length < 4 || val[0] != '{') return false;

        int searchFrom = 0;
        while (searchFrom < val.Length)
        {
            int idx = val.Slice(searchFrom).IndexOf(fieldName, StringComparison.Ordinal);
            if (idx < 0) return false;

            int absIdx = searchFrom + idx;
            bool validStart = absIdx == 0 || (!char.IsLetterOrDigit(val[absIdx - 1]) && val[absIdx - 1] != '_');
            int afterKey = absIdx + fieldName.Length;
            if (validStart && afterKey < val.Length && val[afterKey] == ':')
            {
                ReadOnlySpan<char> afterColon = val.Slice(afterKey + 1).TrimStart();
                int end = afterColon.IndexOfAny(',', '}');
                ReadOnlySpan<char> slice = end >= 0 ? afterColon.Slice(0, end).Trim() : afterColon.Trim();
                result = slice.ToString();
                return result.Length > 0;
            }

            searchFrom = absIdx + 1;
        }

        return false;
    }

    private static string UnquoteYamlScalar(ReadOnlySpan<char> val)
    {
        val = val.Trim();
        if (val.Length >= 2 &&
            ((val[0] == '"' && val[val.Length - 1] == '"') ||
             (val[0] == '\'' && val[val.Length - 1] == '\'')))
        {
            val = val.Slice(1, val.Length - 2);
        }
        return val.ToString();
    }

    private static string NormalizeBackingFieldKey(string keyStr)
    {
        const string suffix = ">k__BackingField";
        if (keyStr.Length > suffix.Length + 1 &&
            keyStr[0] == '<' &&
            keyStr.EndsWith(suffix, StringComparison.Ordinal))
        {
            string inner = keyStr.Substring(1, keyStr.Length - 1 - suffix.Length);
            if (IsValidCSharpIdentifier(inner))
            {
                return inner;
            }
        }
        return keyStr;
    }

    private static bool IsValidCSharpIdentifier(string s)
    {
        if (s.Length == 0) return false;
        char first = s[0];
        if (!((first >= 'A' && first <= 'Z') || (first >= 'a' && first <= 'z') || first == '_'))
        {
            return false;
        }
        for (int i = 1; i < s.Length; i++)
        {
            char c = s[i];
            if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_'))
            {
                return false;
            }
        }
        return true;
    }

    private static Dictionary<string, string> BuildGameObjectPathCache(
        Dictionary<string, string> goNames,
        Dictionary<string, TransformInfo> transforms,
        Dictionary<string, string> goToTransform)
    {
        var cache = new Dictionary<string, string>(StringComparer.Ordinal);
        var stack = new Stack<string>();
        var visited = new HashSet<string>(StringComparer.Ordinal);

        foreach (var goId in goNames.Keys)
        {
            if (cache.ContainsKey(goId)) continue;

            stack.Clear();
            visited.Clear();
            string curGo = goId;

            while (!string.IsNullOrEmpty(curGo) && curGo != "0" && visited.Add(curGo))
            {
                if (cache.TryGetValue(curGo, out var cachedPath))
                {
                    stack.Push(cachedPath);
                    break;
                }

                string name = goNames.TryGetValue(curGo, out var n) && !string.IsNullOrEmpty(n) ? n : "GameObject";
                stack.Push(name);

                if (!goToTransform.TryGetValue(curGo, out var trId) ||
                    !transforms.TryGetValue(trId, out var trInfo) ||
                    string.IsNullOrEmpty(trInfo.FatherTransformId) ||
                    trInfo.FatherTransformId == "0" ||
                    !transforms.TryGetValue(trInfo.FatherTransformId, out var fatherTr))
                {
                    break;
                }

                curGo = fatherTr.GameObjectId;
            }

            if (stack.Count > 0)
            {
                cache[goId] = string.Join('/', stack);
            }
        }

        return cache;
    }

    private static string ResolveGameObjectPath(
        string goId,
        string assetName,
        string fallbackAssetName,
        Dictionary<string, string> goPathCache)
    {
        if (!string.IsNullOrEmpty(goId) && goId != "0" && goPathCache.TryGetValue(goId, out var path))
        {
            return path;
        }
        return !string.IsNullOrEmpty(assetName) ? assetName : fallbackAssetName;
    }

    private readonly record struct TransformInfo(string GameObjectId, string FatherTransformId);
    private readonly record struct FieldEntry(string Name, string Value, int Line);

    private sealed class MonoBehaviourBlock
    {
        public string FileId { get; }
        public int ScriptLine { get; set; }
        public string GameObjectId { get; set; } = "0";
        public string AssetName { get; set; } = string.Empty;
        public string ScriptGuid { get; set; } = string.Empty;
        public string CorrespondingSourceGuid { get; set; } = string.Empty;
        public string CorrespondingSourceFileId { get; set; } = string.Empty;
        public Dictionary<string, string> Fields { get; } = new(StringComparer.Ordinal);
        public List<FieldEntry> FieldRecords { get; } = new();
        public List<FieldEntry> SequenceGuidReferences { get; } = new();
        public List<PendingCallback> PendingCallbacks { get; } = new();
        public string? PendingListName { get; set; }
        public int PendingListLine { get; set; }
        public int PendingListIndent { get; set; }
        public int PendingListItemIndent { get; set; } = -1;
        public int PendingListCount { get; set; }
        public bool HasPendingNestedFields { get; set; }

        public MonoBehaviourBlock(string fileId, int startLine)
        {
            FileId = fileId;
            ScriptLine = startLine;
        }
    }

    private sealed class PendingCallback
    {
        public string TargetFileId { get; set; } = string.Empty;
        public string TargetGuid { get; set; } = string.Empty;
        public string TargetAssemblyTypeName { get; set; } = string.Empty;
        public string MethodName { get; set; } = string.Empty;
        public int MethodLine { get; set; }
    }

    private sealed class PrefabOverrideBlock
    {
        public string FileId { get; }
        public string ParentTransformId { get; set; } = string.Empty;
        public string SourcePrefabGuid { get; set; } = string.Empty;
        public List<PendingMod> Modifications { get; } = new();

        public PrefabOverrideBlock(string fileId)
        {
            FileId = fileId;
        }
    }

    private sealed class PendingMod
    {
        public string TargetFileId { get; set; } = string.Empty;
        public string TargetGuid { get; set; } = string.Empty;
        public string PropertyPath { get; set; } = string.Empty;
        public string Value { get; set; } = string.Empty;
        public string ObjectReference { get; set; } = string.Empty;
        public int Line { get; set; }
    }
}
