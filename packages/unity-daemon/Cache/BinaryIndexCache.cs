using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using UnityBrain.Daemon.Indexing;

namespace UnityBrain.Daemon.Cache;

public sealed record AssetUsageLocationDto(
    string AssetPath,
    string AssetType,
    string AssetGuid,
    string GameObjectPath,
    string FileId,
    int Line,
    string UsageKind,
    string? MethodName = null,
    IReadOnlyDictionary<string, string>? SerializedValues = null);

public sealed record SerializedFieldValueEntryDto(
    string FieldName,
    string Value,
    string AssetPath,
    string AssetType,
    string GameObjectPath,
    string FileId,
    int Line);

public sealed record IndexStatusDto(
    string State,
    int IndexedAssets,
    int IndexedMetas,
    double LastBuildMs);

public sealed record IndexRebuildResultDto(
    int IndexedAssets,
    double ElapsedMs);

internal sealed record CachedMetaEntry(
    string MetaRelPath,
    long LastWriteUtcTicks,
    long Length,
    string Guid,
    string AssetRelPath);

internal sealed record CachedAssetEntry(
    string AssetPath,
    long LastWriteUtcTicks,
    long Length,
    AssetDocumentIndex Document);

public sealed class BinaryIndexCache : IDisposable
{
    private readonly object _stateLock = new();
    private readonly SemaphoreSlim _rebuildLock = new(1, 1);
    private readonly BinaryIndexQueryEngine _queryEngine;
    private Dictionary<string, CachedAssetEntry> _assetEntries = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, CachedMetaEntry> _metaEntries = new(StringComparer.OrdinalIgnoreCase);

    private bool _loadedFromDisk;
    private string _state = "idle";
    private double _lastBuildMs;

    public BinaryIndexCache()
    {
        _queryEngine = new BinaryIndexQueryEngine(_stateLock);
    }

    public void Dispose()
    {
        _rebuildLock.Dispose();
    }

    public void MarkIndexing()
    {
        lock (_stateLock)
        {
            _state = "indexing";
        }
    }

    public IndexStatusDto GetStatus()
    {
        lock (_stateLock)
        {
            return new IndexStatusDto(
                _state,
                _assetEntries.Count,
                _metaEntries.Count,
                _lastBuildMs);
        }
    }

    public IndexRebuildResultDto BuildOrUpdateIndex(string projectRoot, string cacheFilePath, bool forceRebuild = false)
    {
        var sw = Stopwatch.StartNew();
        _rebuildLock.Wait();
        try
        {
            lock (_stateLock)
            {
                _state = "indexing";
            }

            Dictionary<string, CachedMetaEntry> prevMetas;
            Dictionary<string, CachedAssetEntry> prevAssets;

            if (forceRebuild)
            {
                prevMetas = new Dictionary<string, CachedMetaEntry>(StringComparer.OrdinalIgnoreCase);
                prevAssets = new Dictionary<string, CachedAssetEntry>(StringComparer.OrdinalIgnoreCase);
            }
            else
            {
                lock (_stateLock)
                {
                    prevMetas = new Dictionary<string, CachedMetaEntry>(_metaEntries, StringComparer.OrdinalIgnoreCase);
                    prevAssets = new Dictionary<string, CachedAssetEntry>(_assetEntries, StringComparer.OrdinalIgnoreCase);
                }

                if (!_loadedFromDisk && prevAssets.Count == 0 && prevMetas.Count == 0 && File.Exists(cacheFilePath))
                {
                    if (BinaryIndexSerializer.TryLoadFromBinary(cacheFilePath, out var diskLoadedMetas, out var diskLoadedAssets))
                    {
                        prevMetas = diskLoadedMetas;
                        prevAssets = diskLoadedAssets;
                    }
                }
                _loadedFromDisk = true;
            }

            var diskMetas = new List<(string FullPath, string RelPath, long Ticks, long Length)>();
            var diskAssets = new List<(string FullPath, string RelPath, long Ticks, long Length)>();
            var scanRoots = new[]
            {
                Path.Combine(projectRoot, "Assets"),
                Path.Combine(projectRoot, "Packages"),
            };

            foreach (var scanDir in scanRoots)
            {
                foreach (var fileInfo in MetaGuidMap.EnumerateFilesSafe(scanDir))
                {
                    string name = fileInfo.Name;
                    long ticks;
                    long length;
                    try
                    {
                        ticks = fileInfo.LastWriteTimeUtc.Ticks;
                        length = fileInfo.Length;
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        continue;
                    }

                    if (name.EndsWith(".meta", StringComparison.OrdinalIgnoreCase))
                    {
                        string rel = Path.GetRelativePath(projectRoot, fileInfo.FullName).Replace('\\', '/');
                        diskMetas.Add((fileInfo.FullName, rel, ticks, length));
                    }
                    else if (IsIndexableYamlAsset(name))
                    {
                        string rel = Path.GetRelativePath(projectRoot, fileInfo.FullName).Replace('\\', '/');
                        diskAssets.Add((fileInfo.FullName, rel, ticks, length));
                    }
                }
            }

            // 1. Incremental .meta update
            var nextMetas = new Dictionary<string, CachedMetaEntry>(diskMetas.Count, StringComparer.OrdinalIgnoreCase);
            var dirtyMetas = new List<(string FullPath, string RelPath, long Ticks, long Length)>();

            foreach (var m in diskMetas)
            {
                if (!forceRebuild &&
                    prevMetas.TryGetValue(m.RelPath, out var cachedMeta) &&
                    cachedMeta.LastWriteUtcTicks == m.Ticks &&
                    cachedMeta.Length == m.Length)
                {
                    nextMetas[m.RelPath] = cachedMeta;
                }
                else
                {
                    dirtyMetas.Add(m);
                }
            }

            if (dirtyMetas.Count > 0)
            {
                var parsedMetas = new ConcurrentBag<CachedMetaEntry>();
                Parallel.ForEach(dirtyMetas, m =>
                {
                    var guid = MetaGuidMap.TryReadGuidFast(m.FullPath);
                    if (guid != null)
                    {
                        string assetRel = m.RelPath.Substring(0, m.RelPath.Length - ".meta".Length);
                        parsedMetas.Add(new CachedMetaEntry(m.RelPath, m.Ticks, m.Length, guid, assetRel));
                    }
                });

                foreach (var pm in parsedMetas)
                {
                    nextMetas[pm.MetaRelPath] = pm;
                }
            }

            var pathToGuidLookup = new Dictionary<string, string>(nextMetas.Count, StringComparer.OrdinalIgnoreCase);
            foreach (var me in nextMetas.Values)
            {
                pathToGuidLookup[me.AssetRelPath] = me.Guid;
            }

            // 2. Incremental YAML asset update
            var nextAssets = new Dictionary<string, CachedAssetEntry>(diskAssets.Count, StringComparer.OrdinalIgnoreCase);
            var dirtyAssets = new List<(string FullPath, string RelPath, long Ticks, long Length, string Guid)>();

            foreach (var a in diskAssets)
            {
                string assetGuid = pathToGuidLookup.TryGetValue(a.RelPath, out var g) ? g : string.Empty;
                if (!forceRebuild &&
                    prevAssets.TryGetValue(a.RelPath, out var cachedAsset) &&
                    cachedAsset.LastWriteUtcTicks == a.Ticks &&
                    cachedAsset.Length == a.Length &&
                    string.Equals(cachedAsset.Document.AssetGuid, assetGuid, StringComparison.OrdinalIgnoreCase))
                {
                    nextAssets[a.RelPath] = cachedAsset;
                }
                else
                {
                    dirtyAssets.Add((a.FullPath, a.RelPath, a.Ticks, a.Length, assetGuid));
                }
            }

            if (dirtyAssets.Count > 0)
            {
                var parsedDocs = new ConcurrentBag<CachedAssetEntry>();
                Parallel.ForEach(dirtyAssets, a =>
                {
                    try
                    {
                        var doc = UnityYamlStreamParser.ParseFile(a.FullPath, a.RelPath, a.Guid);
                        parsedDocs.Add(new CachedAssetEntry(a.RelPath, a.Ticks, a.Length, doc));
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        // Skip transiently locked or vanished files without failing the entire index
                    }
                });

                foreach (var pd in parsedDocs)
                {
                    nextAssets[pd.AssetPath] = pd;
                }
            }

            bool cacheDirty = dirtyMetas.Count > 0 ||
                              dirtyAssets.Count > 0 ||
                              nextMetas.Count != prevMetas.Count ||
                              nextAssets.Count != prevAssets.Count ||
                              !File.Exists(cacheFilePath);

            // 3. Build fast lookup tables + atomic swap + persist binary cache when dirty
            var tables = BinaryIndexQueryEngine.BuildLookupTables(nextAssets);
            lock (_stateLock)
            {
                _assetEntries = nextAssets;
                _metaEntries = nextMetas;
                _queryEngine.SetTablesUnsafe(tables);
                _lastBuildMs = sw.Elapsed.TotalMilliseconds;
            }
            _loadedFromDisk = true;

            if (cacheDirty)
            {
                try
                {
                    BinaryIndexSerializer.SaveToBinary(cacheFilePath, nextMetas, nextAssets);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    // Persistence failure should not discard valid in-memory index
                }
            }

            sw.Stop();
            lock (_stateLock)
            {
                _lastBuildMs = Math.Round(sw.Elapsed.TotalMilliseconds, 3);
                _state = "ready";
            }

            return new IndexRebuildResultDto(nextAssets.Count, Math.Round(sw.Elapsed.TotalMilliseconds, 3));
        }
        catch
        {
            lock (_stateLock)
            {
                _state = "error";
            }
            throw;
        }
        finally
        {
            try
            {
                _rebuildLock.Release();
            }
            catch (ObjectDisposedException)
            {
            }
        }
    }

    public List<AssetUsageLocationDto> FindByScriptGuid(string scriptGuid)
        => _queryEngine.FindByScriptGuid(scriptGuid);

    public List<AssetUsageLocationDto> FindByMethod(string? scriptGuid, string? className, string methodName)
        => _queryEngine.FindByMethod(scriptGuid, className, methodName);

    public Dictionary<string, List<AssetUsageLocationDto>> FindByMethods(
        string? guid,
        string? className,
        IReadOnlyList<string> methodNames)
        => _queryEngine.FindByMethods(guid, className, methodNames);

    public List<SerializedFieldValueEntryDto> GetSerializedValues(string scriptGuid, string? fieldName = null)
        => _queryEngine.GetSerializedValues(scriptGuid, fieldName);

    private static bool IsIndexableYamlAsset(string fileName)
    {
        return fileName.EndsWith(".unity", StringComparison.OrdinalIgnoreCase) ||
               fileName.EndsWith(".prefab", StringComparison.OrdinalIgnoreCase) ||
               fileName.EndsWith(".asset", StringComparison.OrdinalIgnoreCase) ||
               fileName.EndsWith(".controller", StringComparison.OrdinalIgnoreCase);
    }
}
