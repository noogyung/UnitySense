using System;
using System.Collections.Generic;
using System.Linq;

namespace UnityBrain.Daemon.Cache;

internal sealed class BinaryIndexQueryEngine
{
    private readonly object _stateLock;

    private Dictionary<string, List<AssetUsageLocationDto>> _usagesByScriptGuid = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, List<(string TargetScriptGuid, string TargetTypeName, AssetUsageLocationDto Location)>> _callbacksByMethod = new(StringComparer.Ordinal);
    private Dictionary<string, List<SerializedFieldValueEntryDto>> _fieldsByScriptGuid = new(StringComparer.OrdinalIgnoreCase);

    internal sealed record LookupTables(
        Dictionary<string, List<AssetUsageLocationDto>> UsagesByScriptGuid,
        Dictionary<string, List<(string TargetScriptGuid, string TargetTypeName, AssetUsageLocationDto Location)>> CallbacksByMethod,
        Dictionary<string, List<SerializedFieldValueEntryDto>> FieldsByScriptGuid);

    public BinaryIndexQueryEngine(object stateLock)
    {
        _stateLock = stateLock;
    }

    public void SetTablesUnsafe(LookupTables tables)
    {
        _usagesByScriptGuid = tables.UsagesByScriptGuid;
        _callbacksByMethod = tables.CallbacksByMethod;
        _fieldsByScriptGuid = tables.FieldsByScriptGuid;
    }

    public List<AssetUsageLocationDto> FindByScriptGuid(string scriptGuid)
    {
        if (string.IsNullOrWhiteSpace(scriptGuid)) return new List<AssetUsageLocationDto>();
        lock (_stateLock)
        {
            return _usagesByScriptGuid.TryGetValue(scriptGuid.Trim(), out var list)
                ? new List<AssetUsageLocationDto>(list)
                : new List<AssetUsageLocationDto>();
        }
    }

    public List<AssetUsageLocationDto> FindByMethod(string? scriptGuid, string? className, string methodName)
    {
        if (string.IsNullOrWhiteSpace(methodName)) return new List<AssetUsageLocationDto>();
        string trimmedMethod = methodName.Trim();
        string? trimmedGuid = string.IsNullOrWhiteSpace(scriptGuid) ? null : scriptGuid.Trim();
        string? trimmedClass = string.IsNullOrWhiteSpace(className) ? null : className.Trim();

        lock (_stateLock)
        {
            return FindByMethodCore(trimmedGuid, trimmedClass, trimmedMethod);
        }
    }

    public Dictionary<string, List<AssetUsageLocationDto>> FindByMethods(
        string? guid,
        string? className,
        IReadOnlyList<string> methodNames)
    {
        var results = new Dictionary<string, List<AssetUsageLocationDto>>(StringComparer.Ordinal);
        if (methodNames == null || methodNames.Count == 0)
        {
            return results;
        }

        string? trimmedGuid = string.IsNullOrWhiteSpace(guid) ? null : guid.Trim();
        string? trimmedClass = string.IsNullOrWhiteSpace(className) ? null : className.Trim();

        lock (_stateLock)
        {
            foreach (var rawMethod in methodNames)
            {
                if (string.IsNullOrWhiteSpace(rawMethod)) continue;
                string trimmedMethod = rawMethod.Trim();
                if (results.ContainsKey(trimmedMethod)) continue;
                results[trimmedMethod] = FindByMethodCore(trimmedGuid, trimmedClass, trimmedMethod);
            }
        }
        return results;
    }

    public List<SerializedFieldValueEntryDto> GetSerializedValues(string scriptGuid, string? fieldName = null)
    {
        if (string.IsNullOrWhiteSpace(scriptGuid)) return new List<SerializedFieldValueEntryDto>();
        lock (_stateLock)
        {
            if (!_fieldsByScriptGuid.TryGetValue(scriptGuid.Trim(), out var list))
            {
                return new List<SerializedFieldValueEntryDto>();
            }

            if (string.IsNullOrWhiteSpace(fieldName))
            {
                return new List<SerializedFieldValueEntryDto>(list);
            }

            return list
                .Where(f => string.Equals(f.FieldName, fieldName.Trim(), StringComparison.Ordinal))
                .ToList();
        }
    }

    private List<AssetUsageLocationDto> FindByMethodCore(string? trimmedGuid, string? trimmedClass, string trimmedMethod)
    {
        var results = new List<AssetUsageLocationDto>();
        if (!_callbacksByMethod.TryGetValue(trimmedMethod, out var entries))
        {
            return results;
        }

        foreach (var entry in entries)
        {
            bool guidMatch = trimmedGuid != null &&
                             !string.IsNullOrEmpty(entry.TargetScriptGuid) &&
                             string.Equals(entry.TargetScriptGuid, trimmedGuid, StringComparison.OrdinalIgnoreCase);

            bool classMatch = trimmedClass != null &&
                              !string.IsNullOrEmpty(entry.TargetTypeName) &&
                              string.Equals(entry.TargetTypeName, trimmedClass, StringComparison.Ordinal);

            if (trimmedGuid == null && trimmedClass == null)
            {
                results.Add(entry.Location);
            }
            else if (guidMatch || (string.IsNullOrEmpty(entry.TargetScriptGuid) && classMatch) ||
                     (trimmedGuid == null && classMatch))
            {
                results.Add(entry.Location);
            }
        }
        return results;
    }

    public static LookupTables BuildLookupTables(Dictionary<string, CachedAssetEntry> nextAssets)
    {
        var usagesByGuid = new Dictionary<string, List<AssetUsageLocationDto>>(StringComparer.OrdinalIgnoreCase);
        var callbacksByMethod = new Dictionary<string, List<(string, string, AssetUsageLocationDto)>>(StringComparer.Ordinal);
        var fieldsByGuid = new Dictionary<string, List<SerializedFieldValueEntryDto>>(StringComparer.OrdinalIgnoreCase);

        var componentScriptMap = new Dictionary<(string AssetGuid, string FileId), string>();
        var prefabParentMap = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        var correspondingSourceMap = new Dictionary<(string AssetGuid, string FileId), (string SourceGuid, string SourceFileId)>();

        foreach (var entry in nextAssets.Values)
        {
            var doc = entry.Document;
            if (string.IsNullOrEmpty(doc.AssetGuid)) continue;
            string normalizedDocGuid = doc.AssetGuid.ToLowerInvariant();
            if (doc.SourcePrefabGuids != null && doc.SourcePrefabGuids.Count > 0)
            {
                if (!prefabParentMap.TryGetValue(normalizedDocGuid, out var parents))
                {
                    parents = new List<string>(doc.SourcePrefabGuids.Count);
                    prefabParentMap[normalizedDocGuid] = parents;
                }
                foreach (var parentGuid in doc.SourcePrefabGuids)
                {
                    if (!string.IsNullOrEmpty(parentGuid) &&
                        !parents.Contains(parentGuid, StringComparer.OrdinalIgnoreCase))
                    {
                        parents.Add(parentGuid);
                    }
                }
            }
            if (doc.CorrespondingSources != null)
            {
                foreach (var corr in doc.CorrespondingSources)
                {
                    if (!string.IsNullOrEmpty(corr.FileId) &&
                        !string.IsNullOrEmpty(corr.SourceGuid) &&
                        !string.IsNullOrEmpty(corr.SourceFileId))
                    {
                        correspondingSourceMap[(normalizedDocGuid, corr.FileId)] =
                            (corr.SourceGuid.ToLowerInvariant(), corr.SourceFileId);
                    }
                }
            }
            foreach (var comp in doc.ComponentUsages)
            {
                if (comp.UsageKind == "component" &&
                    !string.IsNullOrEmpty(comp.FileId) &&
                    !string.IsNullOrEmpty(comp.ScriptGuid))
                {
                    componentScriptMap[(normalizedDocGuid, comp.FileId)] = comp.ScriptGuid;
                }
            }
        }

        foreach (var entry in nextAssets.Values)
        {
            var doc = entry.Document;
            if (string.IsNullOrEmpty(doc.AssetGuid)) continue;
            foreach (var comp in doc.ComponentUsages)
            {
                if (comp.UsageKind == "prefabOverride" &&
                    !string.IsNullOrEmpty(comp.FileId) &&
                    !string.IsNullOrEmpty(comp.ScriptGuid))
                {
                    var key = (doc.AssetGuid.ToLowerInvariant(), comp.FileId);
                    if (!componentScriptMap.ContainsKey(key))
                    {
                        componentScriptMap[key] = comp.ScriptGuid;
                    }
                }
            }
        }

        string ResolveOverrideScriptGuid(string rawGuid, string fileId)
        {
            string current = rawGuid;
            string currentFileId = fileId;
            if (string.IsNullOrEmpty(current) || string.IsNullOrEmpty(currentFileId))
            {
                return current;
            }
            for (int hop = 0; hop < 8; hop++)
            {
                string normalizedCurrent = current.ToLowerInvariant();
                if (componentScriptMap.TryGetValue((normalizedCurrent, currentFileId), out var next) &&
                    !string.Equals(next, current, StringComparison.OrdinalIgnoreCase))
                {
                    current = next;
                    continue;
                }
                if (correspondingSourceMap.TryGetValue((normalizedCurrent, currentFileId), out var corr) &&
                    (!string.Equals(corr.SourceGuid, current, StringComparison.OrdinalIgnoreCase) ||
                     !string.Equals(corr.SourceFileId, currentFileId, StringComparison.Ordinal)))
                {
                    current = corr.SourceGuid;
                    currentFileId = corr.SourceFileId;
                    continue;
                }
                if (prefabParentMap.TryGetValue(normalizedCurrent, out var parentPrefabs))
                {
                    string? matchedParent = null;
                    if (parentPrefabs.Count == 1)
                    {
                        matchedParent = parentPrefabs[0];
                    }
                    else
                    {
                        foreach (var candidate in parentPrefabs)
                        {
                            string normCandidate = candidate.ToLowerInvariant();
                            if (componentScriptMap.ContainsKey((normCandidate, currentFileId)) ||
                                correspondingSourceMap.ContainsKey((normCandidate, currentFileId)) ||
                                prefabParentMap.ContainsKey(normCandidate))
                            {
                                matchedParent = candidate;
                                break;
                            }
                        }
                    }
                    if (!string.IsNullOrEmpty(matchedParent) &&
                        !string.Equals(matchedParent, current, StringComparison.OrdinalIgnoreCase))
                    {
                        current = matchedParent;
                        continue;
                    }
                }
                break;
            }
            return current;
        }

        foreach (var entry in nextAssets.Values)
        {
            var doc = entry.Document;

            foreach (var comp in doc.ComponentUsages)
            {
                string effectiveScriptGuid =
                    comp.UsageKind == "prefabOverride"
                        ? ResolveOverrideScriptGuid(comp.ScriptGuid, comp.FileId)
                        : comp.ScriptGuid;

                if (!usagesByGuid.TryGetValue(effectiveScriptGuid, out var list))
                {
                    list = new List<AssetUsageLocationDto>();
                    usagesByGuid[effectiveScriptGuid] = list;
                }

                list.Add(new AssetUsageLocationDto(
                    doc.AssetPath,
                    doc.AssetType,
                    doc.AssetGuid,
                    comp.GameObjectPath,
                    comp.FileId,
                    comp.Line,
                    comp.UsageKind,
                    null,
                    comp.SerializedValues.Count > 0 ? comp.SerializedValues : null));
            }

            foreach (var cb in doc.EventCallbacks)
            {
                if (!callbacksByMethod.TryGetValue(cb.MethodName, out var list))
                {
                    list = new List<(string, string, AssetUsageLocationDto)>();
                    callbacksByMethod[cb.MethodName] = list;
                }

                string effectiveTargetGuid = !string.IsNullOrEmpty(cb.TargetFileId)
                    ? ResolveOverrideScriptGuid(cb.TargetScriptGuid, cb.TargetFileId)
                    : cb.TargetScriptGuid;

                var loc = new AssetUsageLocationDto(
                    doc.AssetPath,
                    doc.AssetType,
                    doc.AssetGuid,
                    cb.GameObjectPath,
                    cb.FileId,
                    cb.Line,
                    "unityEventCallback",
                    cb.MethodName,
                    null);
                list.Add((effectiveTargetGuid, cb.TargetTypeName, loc));
            }

            foreach (var sv in doc.SerializedValues)
            {
                if (doc.AssetType != "scene" && doc.AssetType != "prefab" && doc.AssetType != "asset")
                {
                    continue;
                }

                string effectiveScriptGuid = ResolveOverrideScriptGuid(sv.ScriptGuid, sv.FileId);
                if (!fieldsByGuid.TryGetValue(effectiveScriptGuid, out var list))
                {
                    list = new List<SerializedFieldValueEntryDto>();
                    fieldsByGuid[effectiveScriptGuid] = list;
                }

                list.Add(new SerializedFieldValueEntryDto(
                    sv.FieldName,
                    sv.Value,
                    doc.AssetPath,
                    doc.AssetType,
                    sv.GameObjectPath,
                    sv.FileId,
                    sv.Line));
            }
        }

        return new LookupTables(usagesByGuid, callbacksByMethod, fieldsByGuid);
    }
}
