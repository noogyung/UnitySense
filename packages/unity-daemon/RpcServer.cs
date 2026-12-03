using System;
using System.Collections.Generic;
using System.IO;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using UnityBrain.Daemon.Cache;

namespace UnityBrain.Daemon;

public sealed class RpcServer : IDisposable
{
    private readonly BinaryIndexCache _cache;
    private readonly string _projectRoot;
    private readonly string _cacheFilePath;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly TaskCompletionSource<bool> _outputAttached = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private volatile Stream? _activeOutput;

    public RpcServer(BinaryIndexCache cache, string projectRoot, string cacheFilePath)
    {
        _cache = cache;
        _projectRoot = projectRoot;
        _cacheFilePath = cacheFilePath;
    }

    public void Dispose()
    {
        _writeLock.Dispose();
    }

    public async Task RunAsync(Stream input, Stream output, CancellationToken cancellationToken = default)
    {
        _activeOutput = output;
        _outputAttached.TrySetResult(true);
        try
        {
            await RunCoreAsync(input, output, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _activeOutput = null;
        }
    }

    public Task WaitForOutputReadyAsync(CancellationToken cancellationToken = default)
        => _outputAttached.Task.WaitAsync(cancellationToken);

    private async Task RunCoreAsync(Stream input, Stream output, CancellationToken cancellationToken)
    {
        var readerState = new StreamFrameBuffer();
        var pendingTasks = new List<Task>();
        var pendingLock = new object();

        void TrackTask(Task task)
        {
            lock (pendingLock)
            {
                pendingTasks.RemoveAll(t => t.IsCompleted);
                pendingTasks.Add(task);
            }
        }

        while (!cancellationToken.IsCancellationRequested)
        {
            byte[]? payload;
            try
            {
                payload = await ReadFrameAsync(input, readerState, cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (InvalidDataException ex)
            {
                try
                {
                    await WriteErrorResponseObjectAsync(output, null, -32700, ex.Message, cancellationToken).ConfigureAwait(false);
                }
                catch
                {
                    break;
                }
                continue;
            }

            if (payload == null)
            {
                break;
            }

            if (payload.Length == 0)
            {
                continue;
            }

            bool shouldStop = false;
            bool hasId = false;
            object? parsedIdObj = null;

            try
            {
                JsonDocument doc;
                try
                {
                    doc = JsonDocument.Parse(payload);
                }
                catch (JsonException)
                {
                    try
                    {
                        await WriteErrorResponseObjectAsync(output, null, -32700, "Parse error", cancellationToken).ConfigureAwait(false);
                    }
                    catch
                    {
                        break;
                    }
                    continue;
                }

                using (doc)
                {
                    var root = doc.RootElement;
                    if (root.ValueKind != JsonValueKind.Object)
                    {
                        await WriteErrorResponseObjectAsync(output, null, -32600, "Invalid Request", cancellationToken).ConfigureAwait(false);
                        continue;
                    }

                    string? method = root.TryGetProperty("method", out var mEl) && mEl.ValueKind == JsonValueKind.String
                        ? mEl.GetString()
                        : null;
                    hasId = root.TryGetProperty("id", out var idEl) && idEl.ValueKind != JsonValueKind.Undefined;
                    if (hasId)
                    {
                        parsedIdObj = ExtractJsonIdValue(idEl);
                    }
                    JsonElement paramsEl = root.TryGetProperty("params", out var pEl) ? pEl : default;

                    if (method == "exit")
                    {
                        break;
                    }

                    object? result = null;
                    string? errorMsg = null;
                    int errorCode = 0;
                    bool skipInlineResponse = false;

                    switch (method)
                    {
                        case "index/status":
                            result = _cache.GetStatus();
                            break;

                        case "index/rebuild":
                        {
                            bool force = paramsEl.ValueKind == JsonValueKind.Object &&
                                         ((paramsEl.TryGetProperty("force", out var fEl) && fEl.ValueKind == JsonValueKind.True) ||
                                          (paramsEl.TryGetProperty("forceFull", out var ffEl) && ffEl.ValueKind == JsonValueKind.True));
                            if (hasId)
                            {
                                var capturedId = parsedIdObj;
                                skipInlineResponse = true;
                                var rebuildTask = Task.Run(async () =>
                                {
                                    try
                                    {
                                        var rebuildResult = _cache.BuildOrUpdateIndex(_projectRoot, _cacheFilePath, force);
                                        await WriteSuccessResponseAsync(output, capturedId, rebuildResult, cancellationToken).ConfigureAwait(false);
                                    }
                                    catch (OperationCanceledException)
                                    {
                                    }
                                    catch (Exception ex)
                                    {
                                        try
                                        {
                                            await WriteErrorResponseObjectAsync(output, capturedId, -32603, ex.Message, cancellationToken).ConfigureAwait(false);
                                        }
                                        catch
                                        {
                                        }
                                    }
                                }, cancellationToken);
                                TrackTask(rebuildTask);
                            }
                            else
                            {
                                var rebuildTask = Task.Run(() => _cache.BuildOrUpdateIndex(_projectRoot, _cacheFilePath, force), cancellationToken);
                                TrackTask(rebuildTask);
                            }
                            break;
                        }

                        case "usage/findByScriptGuid":
                        {
                            string guid = GetStringParam(paramsEl, "scriptGuid")
                                       ?? GetStringParam(paramsEl, "guid")
                                       ?? string.Empty;
                            var locations = _cache.FindByScriptGuid(guid);
                            result = new { locations };
                            break;
                        }

                        case "usage/findByMethod":
                        {
                            string? guid = GetStringParam(paramsEl, "scriptGuid")
                                        ?? GetStringParam(paramsEl, "guid");
                            string? className = GetStringParam(paramsEl, "className");
                            string methodName = GetStringParam(paramsEl, "methodName") ?? string.Empty;
                            var locations = _cache.FindByMethod(guid, className, methodName);
                            result = new { locations };
                            break;
                        }

                        case "usage/findByMethods":
                        {
                            string? guid = GetStringParam(paramsEl, "scriptGuid")
                                        ?? GetStringParam(paramsEl, "guid");
                            string? className = GetStringParam(paramsEl, "className");
                            var methodNames = GetStringArrayParam(paramsEl, "methodNames");
                            var locationsByMethod = _cache.FindByMethods(guid, className, methodNames);
                            result = new { locationsByMethod };
                            break;
                        }

                        case "inspector/getSerializedValues":
                        {
                            string guid = GetStringParam(paramsEl, "scriptGuid")
                                       ?? GetStringParam(paramsEl, "guid")
                                       ?? string.Empty;
                            string? fieldName = GetStringParam(paramsEl, "fieldName");
                            var fields = _cache.GetSerializedValues(guid, fieldName);
                            result = new { fields };
                            break;
                        }

                        case "shutdown":
                            shouldStop = true;
                            result = new { ok = true };
                            break;

                        default:
                            errorCode = -32601;
                            errorMsg = $"Method not found: {method}";
                            break;
                    }

                    if (hasId && !skipInlineResponse)
                    {
                        if (errorMsg != null)
                        {
                            await WriteErrorResponseObjectAsync(output, parsedIdObj, errorCode, errorMsg, cancellationToken).ConfigureAwait(false);
                        }
                        else
                        {
                            await WriteSuccessResponseAsync(output, parsedIdObj, result, cancellationToken).ConfigureAwait(false);
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                if (!hasId)
                {
                    continue;
                }
                try
                {
                    await WriteErrorResponseObjectAsync(output, parsedIdObj, -32603, ex.Message, cancellationToken).ConfigureAwait(false);
                }
                catch
                {
                    break;
                }
            }

            if (shouldStop)
            {
                break;
            }
        }

        Task[] remainingTasks;
        lock (pendingLock)
        {
            remainingTasks = pendingTasks.ToArray();
        }
        if (remainingTasks.Length > 0)
        {
            try
            {
                await Task.WhenAll(remainingTasks).ConfigureAwait(false);
            }
            catch
            {
            }
        }
    }

    private static object? ExtractJsonIdValue(JsonElement idEl)
    {
        return idEl.ValueKind switch
        {
            JsonValueKind.Number => idEl.TryGetInt64(out var l) ? l : idEl.GetDouble(),
            JsonValueKind.String => idEl.GetString(),
            _ => null,
        };
    }

    public static byte[] EncodeFrame(object payloadObject) => RpcFrameReader.EncodeFrame(payloadObject);

    public sealed class StreamFrameBuffer
    {
        public byte[] Buffer = new byte[8192];
        public int Offset;
        public int Count;

        public void Consume(int bytes)
        {
            Offset += bytes;
            Count -= bytes;
            if (Count <= 0)
            {
                Offset = 0;
                Count = 0;
            }
            else if (Offset > Buffer.Length / 2)
            {
                System.Buffer.BlockCopy(Buffer, Offset, Buffer, 0, Count);
                Offset = 0;
            }
        }
    }

    public static Task<byte[]?> ReadFrameAsync(Stream input, StreamFrameBuffer state, CancellationToken cancellationToken = default)
        => RpcFrameReader.ReadFrameAsync(input, state, cancellationToken);

    public async Task SendNotificationAsync(string method, object? @params = null, CancellationToken cancellationToken = default)
    {
        var output = _activeOutput;
        if (output == null)
        {
            return;
        }

        byte[] body = JsonSerializer.SerializeToUtf8Bytes(new
        {
            jsonrpc = "2.0",
            method,
            @params,
        }, RpcFrameReader.JsonOptions);

        await RpcFrameReader.WriteRawJsonFrameAsync(output, _writeLock, body, cancellationToken).ConfigureAwait(false);
    }

    private Task WriteSuccessResponseAsync(Stream output, object? idVal, object? result, CancellationToken ct)
        => RpcFrameReader.WriteSuccessResponseAsync(output, _writeLock, idVal, result, ct);

    private Task WriteErrorResponseObjectAsync(Stream output, object? idVal, int code, string message, CancellationToken ct)
        => RpcFrameReader.WriteErrorResponseObjectAsync(output, _writeLock, idVal, code, message, ct);

    private static string? GetStringParam(JsonElement paramsEl, string propName)
    {
        if (paramsEl.ValueKind == JsonValueKind.Object &&
            paramsEl.TryGetProperty(propName, out var prop) &&
            prop.ValueKind == JsonValueKind.String)
        {
            return prop.GetString();
        }
        return null;
    }

    private static List<string> GetStringArrayParam(JsonElement paramsEl, string propName)
    {
        var result = new List<string>();
        if (paramsEl.ValueKind == JsonValueKind.Object &&
            paramsEl.TryGetProperty(propName, out var prop) &&
            prop.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in prop.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String)
                {
                    var s = item.GetString();
                    if (!string.IsNullOrWhiteSpace(s))
                    {
                        result.Add(s);
                    }
                }
            }
        }
        return result;
    }
}
