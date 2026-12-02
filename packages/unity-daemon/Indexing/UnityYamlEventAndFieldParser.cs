using System;
using System.Collections.Generic;

namespace UnityBrain.Daemon.Indexing;

public static partial class UnityYamlStreamParser
{
    private static readonly HashSet<string> UnityInternalMonoBehaviourFields = new(StringComparer.Ordinal)
    {
        "m_ObjectHideFlags",
        "m_CorrespondingSourceObject",
        "m_PrefabInstance",
        "m_PrefabAsset",
        "m_GameObject",
        "m_Enabled",
        "m_EditorHideFlags",
        "m_Script",
        "m_Name",
        "m_EditorClassIdentifier",
    };

    private static bool IsUnityInternalField(ReadOnlySpan<char> key)
    {
        return key.StartsWith("m_", StringComparison.Ordinal) &&
               UnityInternalMonoBehaviourFields.Contains(key.ToString());
    }

    private static void ParseMonoBehaviourLine(
        ReadOnlySpan<char> trimmed,
        int indent,
        int lineNumber,
        MonoBehaviourBlock mb,
        ref bool inPersistentCallsList,
        ref int persistentCallsIndent,
        ref int persistentCallsItemIndent,
        ref PendingCallback? activeCallback)
    {
        if (inPersistentCallsList &&
            (indent < persistentCallsIndent ||
             (indent == persistentCallsIndent &&
              !trimmed.StartsWith("- ", StringComparison.Ordinal) &&
              !trimmed.SequenceEqual("-"))))
        {
            FlushPendingCallback(mb, ref activeCallback);
            inPersistentCallsList = false;
            persistentCallsItemIndent = -1;
        }

        bool isListItemLine = trimmed.StartsWith("- ", StringComparison.Ordinal) || trimmed.SequenceEqual("-");
        if (inPersistentCallsList &&
            isListItemLine &&
            (persistentCallsItemIndent < 0 ? indent >= persistentCallsIndent : indent == persistentCallsItemIndent))
        {
            persistentCallsItemIndent = indent;
            FlushPendingCallback(mb, ref activeCallback);
            activeCallback = new PendingCallback { MethodLine = lineNumber };
            if (trimmed.StartsWith("- ", StringComparison.Ordinal))
            {
                ReadOnlySpan<char> itemRest = trimmed.Slice(2).TrimStart();
                if (TrySplitKeyValue(itemRest, out var k0, out var v0))
                {
                    ApplyCallbackField(activeCallback, k0, v0, lineNumber);
                }
            }
            return;
        }

        int activeCallbackBaseIndent = persistentCallsItemIndent >= 0 ? persistentCallsItemIndent : persistentCallsIndent;
        if (inPersistentCallsList && activeCallback != null && indent > activeCallbackBaseIndent)
        {
            if (TrySplitKeyValue(trimmed, out var ck, out var cv))
            {
                ApplyCallbackField(activeCallback, ck, cv, lineNumber);
            }
            return;
        }

        if (TrySplitKeyValue(trimmed, out var earlyKey, out var earlyVal))
        {
            if (earlyKey.SequenceEqual("m_PersistentCalls") && earlyVal.Length == 0)
            {
                if (mb.PendingListName != null)
                {
                    mb.PendingListName = null;
                    mb.PendingListCount = 0;
                    mb.PendingListItemIndent = -1;
                    mb.HasPendingNestedFields = false;
                }
                return;
            }
            if (earlyKey.SequenceEqual("m_Calls") && earlyVal.Length == 0)
            {
                if (mb.PendingListName != null)
                {
                    mb.PendingListName = null;
                    mb.PendingListCount = 0;
                    mb.PendingListItemIndent = -1;
                    mb.HasPendingNestedFields = false;
                }
                inPersistentCallsList = true;
                persistentCallsIndent = indent;
                persistentCallsItemIndent = -1;
                return;
            }
        }

        if (mb.PendingListName != null)
        {
            if (!mb.HasPendingNestedFields &&
                indent >= mb.PendingListIndent &&
                (trimmed.StartsWith("- ", StringComparison.Ordinal) || trimmed.SequenceEqual("-")))
            {
                if (mb.PendingListItemIndent < 0 || indent == mb.PendingListItemIndent)
                {
                    mb.PendingListItemIndent = indent;
                    mb.PendingListCount++;
                }
                if (trimmed.StartsWith("- ", StringComparison.Ordinal))
                {
                    ReadOnlySpan<char> itemRest = trimmed.Slice(2).TrimStart();
                    if (TryExtractFieldFromFlowMap(itemRest, "guid", out var directGuid) &&
                        !string.IsNullOrEmpty(directGuid) &&
                        !string.Equals(directGuid, "00000000000000000000000000000000", StringComparison.Ordinal))
                    {
                        mb.SequenceGuidReferences.Add(new FieldEntry(mb.PendingListName, itemRest.ToString(), lineNumber));
                    }
                    else if (TrySplitKeyValue(itemRest, out var itemKey, out var itemVal) &&
                             !IsUnityInternalField(itemKey) &&
                             TryExtractFieldFromFlowMap(itemVal, "guid", out var itemValGuid) &&
                             !string.IsNullOrEmpty(itemValGuid) &&
                             !string.Equals(itemValGuid, "00000000000000000000000000000000", StringComparison.Ordinal))
                    {
                        string nestedKey = $"{mb.PendingListName}.{NormalizeBackingFieldKey(itemKey.ToString())}";
                        mb.SequenceGuidReferences.Add(new FieldEntry(nestedKey, itemVal.ToString(), lineNumber));
                    }
                }
                return;
            }
            if (indent <= mb.PendingListIndent)
            {
                FlushPendingList(mb);
            }
            else
            {
                if (mb.PendingListCount == 0 &&
                    !trimmed.StartsWith("- ", StringComparison.Ordinal) &&
                    !trimmed.SequenceEqual("-") &&
                    TrySplitKeyValue(trimmed, out var subKey, out var subVal))
                {
                    mb.HasPendingNestedFields = true;
                    if (subVal.Length > 0 &&
                        !IsUnityInternalField(subKey) &&
                        !subKey.SequenceEqual("fileID"))
                    {
                        string cleanSubKey = NormalizeBackingFieldKey(subKey.ToString());
                        string nestedKey = $"{mb.PendingListName}.{cleanSubKey}";
                        string cleanSubVal = UnquoteYamlScalar(subVal);
                        if (cleanSubVal.Length > 0)
                        {
                            mb.Fields[nestedKey] = cleanSubVal;
                            mb.FieldRecords.Add(new FieldEntry(nestedKey, cleanSubVal, lineNumber));
                        }
                    }
                }
                else if (mb.PendingListCount > 0 &&
                         !trimmed.StartsWith("- ", StringComparison.Ordinal) &&
                         !trimmed.SequenceEqual("-") &&
                         TrySplitKeyValue(trimmed, out var subKey2, out var subVal2) &&
                         !IsUnityInternalField(subKey2) &&
                         TryExtractFieldFromFlowMap(subVal2, "guid", out var subGuid) &&
                         !string.IsNullOrEmpty(subGuid) &&
                         !string.Equals(subGuid, "00000000000000000000000000000000", StringComparison.Ordinal))
                {
                    string cleanSubKey2 = NormalizeBackingFieldKey(subKey2.ToString());
                    string nestedKey2 = $"{mb.PendingListName}.{cleanSubKey2}";
                    mb.SequenceGuidReferences.Add(new FieldEntry(nestedKey2, subVal2.ToString(), lineNumber));
                }
                return;
            }
        }

        if (!TrySplitKeyValue(trimmed, out var key, out var val))
        {
            return;
        }

        if (indent != 2)
        {
            return;
        }

        if (key.SequenceEqual("m_CorrespondingSourceObject"))
        {
            if (TryExtractFieldFromFlowMap(val, "guid", out var srcGuid) &&
                !string.IsNullOrEmpty(srcGuid) &&
                !string.Equals(srcGuid, "00000000000000000000000000000000", StringComparison.Ordinal))
            {
                mb.CorrespondingSourceGuid = srcGuid.ToLowerInvariant();
            }
            if (TryExtractFieldFromFlowMap(val, "fileID", out var srcFileId) &&
                !string.IsNullOrEmpty(srcFileId) &&
                srcFileId != "0")
            {
                mb.CorrespondingSourceFileId = srcFileId;
            }
            return;
        }

        if (key.SequenceEqual("m_GameObject"))
        {
            if (TryExtractFieldFromFlowMap(val, "fileID", out var goId))
            {
                mb.GameObjectId = goId;
            }
            return;
        }

        if (key.SequenceEqual("m_Script"))
        {
            mb.ScriptLine = lineNumber;
            if (TryExtractFieldFromFlowMap(val, "guid", out var guid))
            {
                mb.ScriptGuid = guid.ToLowerInvariant();
            }
            return;
        }

        if (key.SequenceEqual("m_Name"))
        {
            mb.AssetName = UnquoteYamlScalar(val);
            return;
        }

        if (IsUnityInternalField(key))
        {
            return;
        }

        string keyStr = NormalizeBackingFieldKey(key.ToString());
        if (val.SequenceEqual("[]"))
        {
            mb.Fields[keyStr] = "[0 items]";
            mb.FieldRecords.Add(new FieldEntry(keyStr, "[0 items]", lineNumber));
            return;
        }

        if (val.Length == 0)
        {
            mb.PendingListName = keyStr;
            mb.PendingListLine = lineNumber;
            mb.PendingListIndent = indent;
            mb.PendingListItemIndent = -1;
            mb.PendingListCount = 0;
            mb.HasPendingNestedFields = false;
            return;
        }

        string cleanVal = UnquoteYamlScalar(val);
        if (cleanVal.Length == 0)
        {
            return;
        }

        mb.Fields[keyStr] = cleanVal;
        mb.FieldRecords.Add(new FieldEntry(keyStr, cleanVal, lineNumber));
    }

    private static void ApplyCallbackField(PendingCallback cb, ReadOnlySpan<char> key, ReadOnlySpan<char> val, int lineNumber)
    {
        if (key.SequenceEqual("m_Target"))
        {
            if (TryExtractFieldFromFlowMap(val, "fileID", out var fileId))
            {
                cb.TargetFileId = fileId;
            }
            if (TryExtractFieldFromFlowMap(val, "guid", out var guid))
            {
                cb.TargetGuid = guid;
            }
        }
        else if (key.SequenceEqual("m_TargetAssemblyTypeName"))
        {
            cb.TargetAssemblyTypeName = UnquoteYamlScalar(val);
        }
        else if (key.SequenceEqual("m_MethodName"))
        {
            cb.MethodName = UnquoteYamlScalar(val);
            cb.MethodLine = lineNumber;
        }
    }

    private static void FlushPendingCallback(MonoBehaviourBlock? mb, ref PendingCallback? cb)
    {
        if (mb != null && cb != null && !string.IsNullOrEmpty(cb.MethodName))
        {
            mb.PendingCallbacks.Add(cb);
        }
        cb = null;
    }

    private static void FlushPendingList(MonoBehaviourBlock? mb)
    {
        if (mb != null && mb.PendingListName != null)
        {
            if (mb.PendingListCount > 0 && !mb.HasPendingNestedFields)
            {
                string summary = $"[{mb.PendingListCount} items]";
                mb.Fields[mb.PendingListName] = summary;
                mb.FieldRecords.Add(new FieldEntry(mb.PendingListName, summary, mb.PendingListLine));
            }
            mb.PendingListName = null;
            mb.PendingListCount = 0;
            mb.PendingListItemIndent = -1;
            mb.HasPendingNestedFields = false;
        }
    }

    private static string CleanAssemblyTypeName(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        int comma = raw.IndexOf(',');
        string typePart = (comma >= 0 ? raw.Substring(0, comma) : raw).Trim();
        int plus = typePart.LastIndexOf('+');
        if (plus >= 0) return typePart.Substring(plus + 1);
        int dot = typePart.LastIndexOf('.');
        return dot >= 0 ? typePart.Substring(dot + 1) : typePart;
    }

    private static void AppendMonoBehaviourRecords(
        List<MonoBehaviourBlock> monoBehaviourList,
        Dictionary<string, MonoBehaviourBlock> monoBehaviours,
        Dictionary<string, string> goPathCache,
        string fallbackAssetName,
        List<ComponentUsageRecord> componentUsages,
        List<EventCallbackRecord> eventCallbacks,
        List<SerializedValueRecord> serializedValues,
        List<CorrespondingSourceRecord> correspondingSources)
    {
        foreach (var mb in monoBehaviourList)
        {
            string goPath = ResolveGameObjectPath(mb.GameObjectId, mb.AssetName, fallbackAssetName, goPathCache);

            if (!string.IsNullOrEmpty(mb.CorrespondingSourceGuid) &&
                !string.IsNullOrEmpty(mb.CorrespondingSourceFileId))
            {
                correspondingSources.Add(new CorrespondingSourceRecord(
                    mb.FileId,
                    mb.CorrespondingSourceGuid,
                    mb.CorrespondingSourceFileId));
            }

            if (!string.IsNullOrEmpty(mb.ScriptGuid))
            {
                var fieldSnapshot = new Dictionary<string, string>(mb.Fields, StringComparer.Ordinal);
                componentUsages.Add(new ComponentUsageRecord(
                    mb.ScriptGuid,
                    goPath,
                    mb.FileId,
                    mb.ScriptLine,
                    "component",
                    fieldSnapshot));

                foreach (var field in mb.FieldRecords)
                {
                    serializedValues.Add(new SerializedValueRecord(
                        mb.ScriptGuid,
                        field.Name,
                        field.Value,
                        goPath,
                        mb.FileId,
                        field.Line));

                    if (TryExtractFieldFromFlowMap(field.Value.AsSpan(), "guid", out var refGuid) &&
                        !string.IsNullOrEmpty(refGuid) &&
                        !string.Equals(refGuid, "00000000000000000000000000000000", StringComparison.Ordinal))
                    {
                        componentUsages.Add(new ComponentUsageRecord(
                            refGuid.ToLowerInvariant(),
                            goPath,
                            mb.FileId,
                            field.Line,
                            "serializedReference",
                            new Dictionary<string, string> { [field.Name] = field.Value }));
                    }
                }
            }

            foreach (var seqRef in mb.SequenceGuidReferences)
            {
                if (TryExtractFieldFromFlowMap(seqRef.Value.AsSpan(), "guid", out var refGuid) &&
                    !string.IsNullOrEmpty(refGuid) &&
                    !string.Equals(refGuid, "00000000000000000000000000000000", StringComparison.Ordinal))
                {
                    componentUsages.Add(new ComponentUsageRecord(
                        refGuid.ToLowerInvariant(),
                        goPath,
                        mb.FileId,
                        seqRef.Line,
                        "serializedReference",
                        new Dictionary<string, string> { [seqRef.Name] = seqRef.Value }));
                }
            }

            foreach (var cb in mb.PendingCallbacks)
            {
                if (string.IsNullOrEmpty(cb.MethodName)) continue;

                string targetGuid = cb.TargetGuid;
                if (!string.IsNullOrEmpty(cb.TargetFileId) &&
                    cb.TargetFileId != "0" &&
                    monoBehaviours.TryGetValue(cb.TargetFileId, out var targetMb) &&
                    !string.IsNullOrEmpty(targetMb.ScriptGuid))
                {
                    targetGuid = targetMb.ScriptGuid;
                }

                string cleanTypeName = CleanAssemblyTypeName(cb.TargetAssemblyTypeName);
                eventCallbacks.Add(new EventCallbackRecord(
                    targetGuid.ToLowerInvariant(),
                    cleanTypeName,
                    cb.MethodName,
                    goPath,
                    mb.FileId,
                    cb.MethodLine,
                    cb.TargetFileId));
            }
        }
    }
}
