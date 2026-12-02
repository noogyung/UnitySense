using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Threading;
using UnityBrain.Daemon.Indexing;

namespace UnityBrain.Daemon.Cache;

internal static class BinaryIndexSerializer
{
    private const uint MagicHeader = 0x58494255; // "UBIX" little-endian
    private const uint FormatVersion = 4;
    private const int ChecksumByteLength = 32;

    public static void SaveToBinary(
        string cacheFilePath,
        Dictionary<string, CachedMetaEntry> metas,
        Dictionary<string, CachedAssetEntry> assets)
    {
        string? dir = Path.GetDirectoryName(cacheFilePath);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }

        string tempPath = $"{cacheFilePath}.{Guid.NewGuid():N}.tmp";
        try
        {
            using (var ms = new MemoryStream(capacity: 65536))
            using (var writer = new BinaryWriter(ms, System.Text.Encoding.UTF8, leaveOpen: true))
            {
                writer.Write(MagicHeader);
                writer.Write(FormatVersion);

                writer.Write(metas.Count);
                foreach (var m in metas.Values)
                {
                    writer.Write(m.MetaRelPath);
                    writer.Write(m.LastWriteUtcTicks);
                    writer.Write(m.Length);
                    writer.Write(m.Guid);
                    writer.Write(m.AssetRelPath);
                }

                writer.Write(assets.Count);
                foreach (var a in assets.Values)
                {
                    writer.Write(a.AssetPath);
                    writer.Write(a.LastWriteUtcTicks);
                    writer.Write(a.Length);
                    writer.Write(a.Document.AssetType);
                    writer.Write(a.Document.AssetGuid);

                    writer.Write(a.Document.ComponentUsages.Count);
                    foreach (var c in a.Document.ComponentUsages)
                    {
                        writer.Write(c.ScriptGuid);
                        writer.Write(c.GameObjectPath);
                        writer.Write(c.FileId);
                        writer.Write(c.Line);
                        writer.Write(c.UsageKind);
                        writer.Write(c.SerializedValues.Count);
                        foreach (var kvp in c.SerializedValues)
                        {
                            writer.Write(kvp.Key);
                            writer.Write(kvp.Value);
                        }
                    }

                    writer.Write(a.Document.EventCallbacks.Count);
                    foreach (var cb in a.Document.EventCallbacks)
                    {
                        writer.Write(cb.TargetScriptGuid);
                        writer.Write(cb.TargetTypeName);
                        writer.Write(cb.MethodName);
                        writer.Write(cb.GameObjectPath);
                        writer.Write(cb.FileId);
                        writer.Write(cb.Line);
                        writer.Write(cb.TargetFileId);
                    }

                    writer.Write(a.Document.SerializedValues.Count);
                    foreach (var sv in a.Document.SerializedValues)
                    {
                        writer.Write(sv.ScriptGuid);
                        writer.Write(sv.FieldName);
                        writer.Write(sv.Value);
                        writer.Write(sv.GameObjectPath);
                        writer.Write(sv.FileId);
                        writer.Write(sv.Line);
                    }

                    var srcPrefabs = a.Document.SourcePrefabGuids;
                    writer.Write(srcPrefabs?.Count ?? 0);
                    if (srcPrefabs != null)
                    {
                        foreach (var sp in srcPrefabs)
                        {
                            writer.Write(sp);
                        }
                    }

                    var corrSources = a.Document.CorrespondingSources;
                    writer.Write(corrSources?.Count ?? 0);
                    if (corrSources != null)
                    {
                        foreach (var cs in corrSources)
                        {
                            writer.Write(cs.FileId);
                            writer.Write(cs.SourceGuid);
                            writer.Write(cs.SourceFileId);
                        }
                    }
                }

                writer.Flush();
                byte[] payload = ms.GetBuffer();
                int payloadLength = (int)ms.Length;
                byte[] checksum = SHA256.HashData(payload.AsSpan(0, payloadLength));

                using var fs = new FileStream(tempPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536);
                fs.Write(payload, 0, payloadLength);
                fs.Write(checksum, 0, checksum.Length);
                fs.Flush();
            }

            MoveWithRetry(tempPath, cacheFilePath);
        }
        finally
        {
            try
            {
                if (File.Exists(tempPath)) File.Delete(tempPath);
            }
            catch
            {
                // Ignore temp cleanup failure
            }
        }
    }

    public static bool TryLoadFromBinary(
        string cacheFilePath,
        out Dictionary<string, CachedMetaEntry> metasOut,
        out Dictionary<string, CachedAssetEntry> assetsOut)
    {
        metasOut = new Dictionary<string, CachedMetaEntry>(StringComparer.OrdinalIgnoreCase);
        assetsOut = new Dictionary<string, CachedAssetEntry>(StringComparer.OrdinalIgnoreCase);

        try
        {
            byte[] allBytes = File.ReadAllBytes(cacheFilePath);
            if (allBytes.Length < 16 + ChecksumByteLength)
            {
                return false;
            }

            int payloadLength = allBytes.Length - ChecksumByteLength;
            ReadOnlySpan<byte> payloadSpan = allBytes.AsSpan(0, payloadLength);
            ReadOnlySpan<byte> storedChecksum = allBytes.AsSpan(payloadLength, ChecksumByteLength);
            Span<byte> actualChecksum = stackalloc byte[ChecksumByteLength];
            SHA256.HashData(payloadSpan, actualChecksum);
            if (!CryptographicOperations.FixedTimeEquals(storedChecksum, actualChecksum))
            {
                return false;
            }

            using var fs = new MemoryStream(allBytes, 0, payloadLength, writable: false);
            using var reader = new BinaryReader(fs);

            if (reader.ReadUInt32() != MagicHeader || reader.ReadUInt32() != FormatVersion)
            {
                return false;
            }

            int metaCount = reader.ReadInt32();
            if (!TryValidateCount(metaCount, fs.Length - fs.Position)) return false;
            var metas = new Dictionary<string, CachedMetaEntry>(metaCount, StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < metaCount; i++)
            {
                string metaRel = reader.ReadString();
                long ticks = reader.ReadInt64();
                long len = reader.ReadInt64();
                string guid = reader.ReadString();
                string assetRel = reader.ReadString();
                metas[metaRel] = new CachedMetaEntry(metaRel, ticks, len, guid, assetRel);
            }

            int assetCount = reader.ReadInt32();
            if (!TryValidateCount(assetCount, fs.Length - fs.Position)) return false;
            var assets = new Dictionary<string, CachedAssetEntry>(assetCount, StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < assetCount; i++)
            {
                string assetPath = reader.ReadString();
                long ticks = reader.ReadInt64();
                long len = reader.ReadInt64();
                string assetType = reader.ReadString();
                string assetGuid = reader.ReadString();

                int compCount = reader.ReadInt32();
                if (!TryValidateCount(compCount, fs.Length - fs.Position)) return false;
                var comps = new List<ComponentUsageRecord>(compCount);
                for (int c = 0; c < compCount; c++)
                {
                    string sGuid = reader.ReadString();
                    string goPath = reader.ReadString();
                    string fileId = reader.ReadString();
                    int line = reader.ReadInt32();
                    string usageKind = reader.ReadString();
                    int dictCount = reader.ReadInt32();
                    if (!TryValidateCount(dictCount, fs.Length - fs.Position)) return false;
                    var dict = new Dictionary<string, string>(dictCount, StringComparer.Ordinal);
                    for (int d = 0; d < dictCount; d++)
                    {
                        string k = reader.ReadString();
                        string v = reader.ReadString();
                        dict[k] = v;
                    }
                    comps.Add(new ComponentUsageRecord(sGuid, goPath, fileId, line, usageKind, dict));
                }

                int cbCount = reader.ReadInt32();
                if (!TryValidateCount(cbCount, fs.Length - fs.Position)) return false;
                var cbs = new List<EventCallbackRecord>(cbCount);
                for (int c = 0; c < cbCount; c++)
                {
                    string tGuid = reader.ReadString();
                    string tType = reader.ReadString();
                    string mName = reader.ReadString();
                    string goPath = reader.ReadString();
                    string fileId = reader.ReadString();
                    int line = reader.ReadInt32();
                    string tFileId = reader.ReadString();
                    cbs.Add(new EventCallbackRecord(tGuid, tType, mName, goPath, fileId, line, tFileId));
                }

                int svCount = reader.ReadInt32();
                if (!TryValidateCount(svCount, fs.Length - fs.Position)) return false;
                var svs = new List<SerializedValueRecord>(svCount);
                for (int s = 0; s < svCount; s++)
                {
                    string sGuid = reader.ReadString();
                    string fName = reader.ReadString();
                    string val = reader.ReadString();
                    string goPath = reader.ReadString();
                    string fileId = reader.ReadString();
                    int line = reader.ReadInt32();
                    svs.Add(new SerializedValueRecord(sGuid, fName, val, goPath, fileId, line));
                }

                int srcPrefabCount = reader.ReadInt32();
                if (!TryValidateCount(srcPrefabCount, fs.Length - fs.Position)) return false;
                var srcPrefabs = new List<string>(srcPrefabCount);
                for (int p = 0; p < srcPrefabCount; p++)
                {
                    srcPrefabs.Add(reader.ReadString());
                }

                int corrCount = reader.ReadInt32();
                if (!TryValidateCount(corrCount, fs.Length - fs.Position)) return false;
                var corrSources = new List<CorrespondingSourceRecord>(corrCount);
                for (int c = 0; c < corrCount; c++)
                {
                    string fid = reader.ReadString();
                    string sGuid = reader.ReadString();
                    string sFileId = reader.ReadString();
                    corrSources.Add(new CorrespondingSourceRecord(fid, sGuid, sFileId));
                }

                assets[assetPath] = new CachedAssetEntry(
                    assetPath,
                    ticks,
                    len,
                    new AssetDocumentIndex(assetPath, assetType, assetGuid, comps, cbs, svs, srcPrefabs, corrSources));
            }

            metasOut = metas;
            assetsOut = assets;
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static void MoveWithRetry(string sourcePath, string destinationPath)
    {
        const int maxAttempts = 5;
        for (int attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                File.Move(sourcePath, destinationPath, overwrite: true);
                return;
            }
            catch (Exception ex) when ((ex is IOException or UnauthorizedAccessException) && attempt < maxAttempts)
            {
                Thread.Sleep(15 * attempt);
            }
        }
    }

    private static bool TryValidateCount(int count, long remainingBytes)
    {
        return count >= 0 && count <= remainingBytes && count <= 5_000_000;
    }
}
