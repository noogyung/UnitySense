using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace UnityBrain.Daemon.Indexing;

public sealed record ComponentUsageRecord(
    string ScriptGuid,
    string GameObjectPath,
    string FileId,
    int Line,
    string UsageKind,
    IReadOnlyDictionary<string, string> SerializedValues);

public sealed record EventCallbackRecord(
    string TargetScriptGuid,
    string TargetTypeName,
    string MethodName,
    string GameObjectPath,
    string FileId,
    int Line,
    string TargetFileId = "");

public sealed record SerializedValueRecord(
    string ScriptGuid,
    string FieldName,
    string Value,
    string GameObjectPath,
    string FileId,
    int Line);

public sealed record CorrespondingSourceRecord(
    string FileId,
    string SourceGuid,
    string SourceFileId);

public sealed record AssetDocumentIndex(
    string AssetPath,
    string AssetType,
    string AssetGuid,
    List<ComponentUsageRecord> ComponentUsages,
    List<EventCallbackRecord> EventCallbacks,
    List<SerializedValueRecord> SerializedValues,
    List<string>? SourcePrefabGuids = null,
    List<CorrespondingSourceRecord>? CorrespondingSources = null);

public static partial class UnityYamlStreamParser
{
    public static string ClassifyAssetType(string assetPath)
    {
        if (assetPath.EndsWith(".unity", StringComparison.OrdinalIgnoreCase)) return "scene";
        if (assetPath.EndsWith(".prefab", StringComparison.OrdinalIgnoreCase)) return "prefab";
        if (assetPath.EndsWith(".controller", StringComparison.OrdinalIgnoreCase)) return "controller";
        return "asset";
    }

    public static AssetDocumentIndex ParseFile(string fullPath, string assetRelativePath, string assetGuid)
    {
        string normalizedAssetPath = assetRelativePath.Replace('\\', '/');
        string assetType = ClassifyAssetType(normalizedAssetPath);

        using var stream = new FileStream(
            fullPath,
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite,
            bufferSize: 16384,
            options: FileOptions.SequentialScan);

        if (!LooksLikeTextYamlHeader(stream))
        {
            return new AssetDocumentIndex(
                normalizedAssetPath,
                assetType,
                assetGuid.ToLowerInvariant(),
                new List<ComponentUsageRecord>(),
                new List<EventCallbackRecord>(),
                new List<SerializedValueRecord>());
        }

        stream.Position = 0;
        using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        return ParseReader(reader, assetRelativePath, assetGuid);
    }

    private static bool LooksLikeTextYamlHeader(Stream stream)
    {
        Span<byte> buf = stackalloc byte[64];
        int read = stream.Read(buf);
        if (read <= 0) return false;

        int offset = 0;
        if (read >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF)
        {
            offset = 3;
        }
        while (offset < read && (buf[offset] == (byte)' ' || buf[offset] == (byte)'\t' || buf[offset] == (byte)'\r' || buf[offset] == (byte)'\n'))
        {
            offset++;
        }
        if (offset >= read) return false;

        for (int i = offset; i < read; i++)
        {
            if (buf[i] == 0) return false;
        }

        ReadOnlySpan<byte> tail = buf.Slice(offset, read - offset);
        return tail.StartsWith("%YAML"u8) || tail.StartsWith("--- !u!"u8);
    }

    public static AssetDocumentIndex ParseText(string yamlContent, string assetRelativePath, string assetGuid)
    {
        using var reader = new StringReader(yamlContent);
        return ParseReader(reader, assetRelativePath, assetGuid);
    }

    private static AssetDocumentIndex ParseReader(TextReader reader, string assetRelativePath, string assetGuid)
    {
        string normalizedAssetPath = assetRelativePath.Replace('\\', '/');
        string assetType = ClassifyAssetType(normalizedAssetPath);

        var goNames = new Dictionary<string, string>(StringComparer.Ordinal);
        var transforms = new Dictionary<string, TransformInfo>(StringComparer.Ordinal);
        var goToTransform = new Dictionary<string, string>(StringComparer.Ordinal);
        var monoBehaviours = new Dictionary<string, MonoBehaviourBlock>(StringComparer.Ordinal);
        var monoBehaviourList = new List<MonoBehaviourBlock>();
        var prefabOverrides = new List<PrefabOverrideBlock>();

        int currentClassId = -1;
        string currentFileId = string.Empty;
        MonoBehaviourBlock? currentMb = null;
        PrefabOverrideBlock? currentPrefab = null;
        PendingCallback? activeCallback = null;
        PendingMod? activeMod = null;
        bool inPersistentCallsList = false;
        int persistentCallsIndent = 0;
        int persistentCallsItemIndent = -1;
        bool inModificationsList = false;
        int modificationsIndent = 0;
        int modificationsItemIndent = -1;
        bool checkedHeader = false;

        string? line;
        int lineNumber = 0;

        while ((line = reader.ReadLine()) != null)
        {
            lineNumber++;
            ReadOnlySpan<char> span = line.AsSpan();
            if (lineNumber == 1 && span.Length > 0 && span[0] == '\uFEFF')
            {
                span = span.Slice(1);
            }

            if (!checkedHeader)
            {
                if (span.Trim().Length == 0) continue;
                checkedHeader = true;
                if (!span.StartsWith("%YAML", StringComparison.Ordinal) &&
                    !span.StartsWith("--- !u!", StringComparison.Ordinal))
                {
                    break;
                }
            }

            if (span.StartsWith("--- !u!", StringComparison.Ordinal))
            {
                FlushPendingCallback(currentMb, ref activeCallback);
                FlushPendingList(currentMb);
                FlushPendingMod(currentPrefab, ref activeMod);
                inPersistentCallsList = false;
                persistentCallsItemIndent = -1;
                inModificationsList = false;
                modificationsItemIndent = -1;
                currentMb = null;
                currentPrefab = null;

                if (!TryParseDocumentHeader(span, out currentClassId, out currentFileId))
                {
                    currentClassId = -1;
                    currentFileId = string.Empty;
                    continue;
                }

                if (currentClassId == 114)
                {
                    currentMb = new MonoBehaviourBlock(currentFileId, lineNumber);
                    monoBehaviours[currentFileId] = currentMb;
                    monoBehaviourList.Add(currentMb);
                }
                else if (currentClassId == 1001)
                {
                    currentPrefab = new PrefabOverrideBlock(currentFileId);
                }
                continue;
            }

            if (currentClassId == -1) continue;

            int indent = CountLeadingSpaces(span);
            ReadOnlySpan<char> trimmed = span.Slice(indent);
            if (trimmed.Length == 0) continue;

            switch (currentClassId)
            {
                case 1: // GameObject
                    if (indent == 2 && TrySplitKeyValue(trimmed, out var goKey, out var goVal) &&
                        goKey.SequenceEqual("m_Name"))
                    {
                        goNames[currentFileId] = UnquoteYamlScalar(goVal);
                    }
                    break;

                case 4:   // Transform
                case 224: // RectTransform
                    if (indent == 2 && TrySplitKeyValue(trimmed, out var trKey, out var trVal))
                    {
                        if (trKey.SequenceEqual("m_GameObject") &&
                            TryExtractFieldFromFlowMap(trVal, "fileID", out var goId))
                        {
                            var info = transforms.TryGetValue(currentFileId, out var existing)
                                ? existing with { GameObjectId = goId }
                                : new TransformInfo(goId, "0");
                            transforms[currentFileId] = info;
                            if (goId != "0")
                            {
                                goToTransform[goId] = currentFileId;
                            }
                        }
                        else if (trKey.SequenceEqual("m_Father") &&
                                 TryExtractFieldFromFlowMap(trVal, "fileID", out var fatherId))
                        {
                            var info = transforms.TryGetValue(currentFileId, out var existing)
                                ? existing with { FatherTransformId = fatherId }
                                : new TransformInfo("0", fatherId);
                            transforms[currentFileId] = info;
                        }
                    }
                    break;

                case 114 when currentMb != null:
                    ParseMonoBehaviourLine(
                        trimmed,
                        indent,
                        lineNumber,
                        currentMb,
                        ref inPersistentCallsList,
                        ref persistentCallsIndent,
                        ref persistentCallsItemIndent,
                        ref activeCallback);
                    break;

                case 1001 when currentPrefab != null:
                    ParsePrefabInstanceLine(
                        trimmed,
                        indent,
                        lineNumber,
                        currentPrefab,
                        prefabOverrides,
                        ref inModificationsList,
                        ref modificationsIndent,
                        ref modificationsItemIndent,
                        ref activeMod);
                    break;
            }
        }

        FlushPendingCallback(currentMb, ref activeCallback);
        FlushPendingList(currentMb);
        FlushPendingMod(currentPrefab, ref activeMod);

        var goPathCache = BuildGameObjectPathCache(goNames, transforms, goToTransform);

        var componentUsages = new List<ComponentUsageRecord>();
        var eventCallbacks = new List<EventCallbackRecord>();
        var serializedValues = new List<SerializedValueRecord>();
        var sourcePrefabGuids = new List<string>();
        var correspondingSources = new List<CorrespondingSourceRecord>();

        string fallbackAssetName = Path.GetFileNameWithoutExtension(normalizedAssetPath);

        AppendMonoBehaviourRecords(
            monoBehaviourList,
            monoBehaviours,
            goPathCache,
            fallbackAssetName,
            componentUsages,
            eventCallbacks,
            serializedValues,
            correspondingSources);

        AppendPrefabOverrides(
            prefabOverrides,
            transforms,
            goPathCache,
            fallbackAssetName,
            sourcePrefabGuids,
            componentUsages,
            serializedValues);

        return new AssetDocumentIndex(
            normalizedAssetPath,
            assetType,
            assetGuid.ToLowerInvariant(),
            componentUsages,
            eventCallbacks,
            serializedValues,
            sourcePrefabGuids,
            correspondingSources);
    }
}
