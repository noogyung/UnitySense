using System;
using System.Collections.Generic;

namespace UnityBrain.Daemon.Indexing;

public static partial class UnityYamlStreamParser
{
    private static void ParsePrefabInstanceLine(
        ReadOnlySpan<char> trimmed,
        int indent,
        int lineNumber,
        PrefabOverrideBlock prefab,
        List<PrefabOverrideBlock> allPrefabs,
        ref bool inModificationsList,
        ref int modificationsIndent,
        ref int modificationsItemIndent,
        ref PendingMod? activeMod)
    {
        if (inModificationsList &&
            (indent < modificationsIndent ||
             (indent == modificationsIndent &&
              !trimmed.StartsWith("- ", StringComparison.Ordinal) &&
              !trimmed.SequenceEqual("-"))))
        {
            FlushPendingMod(prefab, ref activeMod);
            inModificationsList = false;
            modificationsItemIndent = -1;
        }

        bool isListItemLine = trimmed.StartsWith("- ", StringComparison.Ordinal) || trimmed.SequenceEqual("-");
        if (inModificationsList &&
            isListItemLine &&
            (modificationsItemIndent < 0 ? indent >= modificationsIndent : indent == modificationsItemIndent))
        {
            modificationsItemIndent = indent;
            FlushPendingMod(prefab, ref activeMod);
            activeMod = new PendingMod { Line = lineNumber };
            if (trimmed.StartsWith("- ", StringComparison.Ordinal))
            {
                ReadOnlySpan<char> itemRest = trimmed.Slice(2).TrimStart();
                if (TrySplitKeyValue(itemRest, out var mk0, out var mv0))
                {
                    ApplyModField(activeMod, mk0, mv0, lineNumber);
                }
            }
            return;
        }

        int activeModBaseIndent = modificationsItemIndent >= 0 ? modificationsItemIndent : modificationsIndent;
        if (inModificationsList && activeMod != null && indent > activeModBaseIndent)
        {
            if (TrySplitKeyValue(trimmed, out var mk, out var mv))
            {
                ApplyModField(activeMod, mk, mv, lineNumber);
            }
            return;
        }

        if (TrySplitKeyValue(trimmed, out var key, out var val))
        {
            if (key.SequenceEqual("m_TransformParent") &&
                TryExtractFieldFromFlowMap(val, "fileID", out var parentTr))
            {
                prefab.ParentTransformId = parentTr;
            }
            else if (key.SequenceEqual("m_SourcePrefab") &&
                     TryExtractFieldFromFlowMap(val, "guid", out var srcPrefabGuid) &&
                     !string.IsNullOrEmpty(srcPrefabGuid) &&
                     !string.Equals(srcPrefabGuid, "00000000000000000000000000000000", StringComparison.Ordinal))
            {
                prefab.SourcePrefabGuid = srcPrefabGuid.ToLowerInvariant();
                if (!allPrefabs.Contains(prefab))
                {
                    allPrefabs.Add(prefab);
                }
            }
            else if (key.SequenceEqual("m_Modifications") && val.Length == 0)
            {
                inModificationsList = true;
                modificationsIndent = indent;
                modificationsItemIndent = -1;
                if (!allPrefabs.Contains(prefab))
                {
                    allPrefabs.Add(prefab);
                }
            }
        }
    }

    private static void ApplyModField(PendingMod mod, ReadOnlySpan<char> key, ReadOnlySpan<char> val, int lineNumber)
    {
        if (key.SequenceEqual("target"))
        {
            if (TryExtractFieldFromFlowMap(val, "fileID", out var fid)) mod.TargetFileId = fid;
            if (TryExtractFieldFromFlowMap(val, "guid", out var guid)) mod.TargetGuid = guid;
        }
        else if (key.SequenceEqual("propertyPath"))
        {
            mod.PropertyPath = UnquoteYamlScalar(val);
            mod.Line = lineNumber;
        }
        else if (key.SequenceEqual("value"))
        {
            mod.Value = UnquoteYamlScalar(val);
        }
        else if (key.SequenceEqual("objectReference"))
        {
            if (TryExtractFieldFromFlowMap(val, "fileID", out var objRefFileId) &&
                !string.Equals(objRefFileId, "0", StringComparison.Ordinal))
            {
                mod.ObjectReference = val.Trim().ToString();
            }
        }
    }

    private static void FlushPendingMod(PrefabOverrideBlock? prefab, ref PendingMod? mod)
    {
        if (prefab != null && mod != null && !string.IsNullOrEmpty(mod.TargetGuid))
        {
            prefab.Modifications.Add(mod);
        }
        mod = null;
    }

    private static string ResolveTransformPath(
        string parentTransformId,
        Dictionary<string, TransformInfo> transforms,
        Dictionary<string, string> goPathCache)
    {
        if (string.IsNullOrEmpty(parentTransformId) || parentTransformId == "0")
        {
            return string.Empty;
        }
        if (transforms.TryGetValue(parentTransformId, out var tr) &&
            !string.IsNullOrEmpty(tr.GameObjectId) &&
            goPathCache.TryGetValue(tr.GameObjectId, out var path))
        {
            return path;
        }
        return string.Empty;
    }

    private static void AppendPrefabOverrides(
        List<PrefabOverrideBlock> prefabOverrides,
        Dictionary<string, TransformInfo> transforms,
        Dictionary<string, string> goPathCache,
        string fallbackAssetName,
        List<string> sourcePrefabGuids,
        List<ComponentUsageRecord> componentUsages,
        List<SerializedValueRecord> serializedValues)
    {
        foreach (var prefab in prefabOverrides)
        {
            if (!string.IsNullOrEmpty(prefab.SourcePrefabGuid) &&
                !sourcePrefabGuids.Contains(prefab.SourcePrefabGuid, StringComparer.OrdinalIgnoreCase))
            {
                sourcePrefabGuids.Add(prefab.SourcePrefabGuid);
            }

            string parentPath = ResolveTransformPath(prefab.ParentTransformId, transforms, goPathCache);
            foreach (var mod in prefab.Modifications)
            {
                if (string.IsNullOrEmpty(mod.TargetGuid)) continue;

                string modPath = string.IsNullOrEmpty(parentPath)
                    ? $"{fallbackAssetName} (PrefabOverride)"
                    : $"{parentPath} (PrefabOverride)";

                string modTargetFileId = !string.IsNullOrEmpty(mod.TargetFileId) ? mod.TargetFileId : prefab.FileId;
                var dict = new Dictionary<string, string>(StringComparer.Ordinal);
                if (!string.IsNullOrEmpty(mod.PropertyPath))
                {
                    string effectiveValue = !string.IsNullOrEmpty(mod.Value) ? mod.Value : mod.ObjectReference;
                    dict[mod.PropertyPath] = effectiveValue;
                    serializedValues.Add(new SerializedValueRecord(
                        mod.TargetGuid.ToLowerInvariant(),
                        mod.PropertyPath,
                        effectiveValue,
                        modPath,
                        modTargetFileId,
                        mod.Line));
                }

                componentUsages.Add(new ComponentUsageRecord(
                    mod.TargetGuid.ToLowerInvariant(),
                    modPath,
                    modTargetFileId,
                    mod.Line,
                    "prefabOverride",
                    dict));
            }
        }
    }
}
