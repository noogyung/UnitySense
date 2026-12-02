using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace UnityBrain.Daemon;

internal static class RpcFrameReader
{
    private const int MaxHeaderBytes = 8192;
    private const int MaxContentLength = 16 * 1024 * 1024;

    internal static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    public static byte[] EncodeFrame(object payloadObject)
    {
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(payloadObject, JsonOptions);
        byte[] header = Encoding.ASCII.GetBytes($"Content-Length: {body.Length}\r\n\r\n");
        byte[] combined = new byte[header.Length + body.Length];
        Buffer.BlockCopy(header, 0, combined, 0, header.Length);
        Buffer.BlockCopy(body, 0, combined, header.Length, body.Length);
        return combined;
    }

    public static async Task<byte[]?> ReadFrameAsync(
        Stream input,
        RpcServer.StreamFrameBuffer state,
        CancellationToken cancellationToken = default)
    {
        int headerEndIdx = -1;
        int sepLen = 4;

        while (true)
        {
            if (state.Count > 0 && TryFindHeaderTerminator(state.Buffer, state.Offset, state.Count, out headerEndIdx, out sepLen))
            {
                break;
            }

            if (state.Count >= MaxHeaderBytes)
            {
                state.Count = 0;
                state.Offset = 0;
                throw new InvalidDataException($"RPC header exceeded {MaxHeaderBytes} bytes.");
            }

            if (state.Offset + state.Count == state.Buffer.Length)
            {
                if (state.Offset > 0)
                {
                    System.Buffer.BlockCopy(state.Buffer, state.Offset, state.Buffer, 0, state.Count);
                    state.Offset = 0;
                }
                else
                {
                    Array.Resize(ref state.Buffer, Math.Max(state.Buffer.Length * 2, MaxHeaderBytes + 64));
                }
            }

            int n = await input.ReadAsync(state.Buffer, state.Offset + state.Count, state.Buffer.Length - (state.Offset + state.Count), cancellationToken).ConfigureAwait(false);
            if (n == 0)
            {
                return null;
            }
            state.Count += n;
        }

        string headerText = Encoding.ASCII.GetString(state.Buffer, state.Offset, headerEndIdx);
        int contentLength;
        try
        {
            contentLength = ParseContentLength(headerText);
        }
        catch
        {
            state.Consume(headerEndIdx + sepLen);
            throw;
        }
        state.Consume(headerEndIdx + sepLen);

        byte[] payload = new byte[contentLength];
        int filled = 0;
        if (state.Count > 0)
        {
            int copyNow = Math.Min(state.Count, contentLength);
            System.Buffer.BlockCopy(state.Buffer, state.Offset, payload, 0, copyNow);
            state.Consume(copyNow);
            filled = copyNow;
        }

        while (filled < contentLength)
        {
            int read = await input.ReadAsync(payload, filled, contentLength - filled, cancellationToken).ConfigureAwait(false);
            if (read == 0)
            {
                return null;
            }
            filled += read;
        }
        return payload;
    }

    private static int ParseContentLength(string headerText)
    {
        int contentLength = -1;
        foreach (var rawLine in headerText.Split('\n'))
        {
            string line = rawLine.Trim('\r', ' ');
            if (line.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase))
            {
                if (int.TryParse(
                        line.Substring("Content-Length:".Length).Trim(),
                        NumberStyles.Integer,
                        CultureInfo.InvariantCulture,
                        out var parsed))
                {
                    contentLength = parsed;
                    break;
                }
            }
        }

        if (contentLength < 0 || contentLength > MaxContentLength)
        {
            throw new InvalidDataException($"Missing or invalid Content-Length header: {contentLength}");
        }

        return contentLength;
    }

    private static bool TryFindHeaderTerminator(byte[] buf, int offset, int count, out int headerLength, out int sepLen)
    {
        for (int i = 0; i <= count - 2; i++)
        {
            int p = offset + i;
            if (i <= count - 4 && buf[p] == '\r' && buf[p + 1] == '\n' && buf[p + 2] == '\r' && buf[p + 3] == '\n')
            {
                headerLength = i;
                sepLen = 4;
                return true;
            }
            if (buf[p] == '\n' && buf[p + 1] == '\n')
            {
                headerLength = i;
                sepLen = 2;
                return true;
            }
        }
        headerLength = -1;
        sepLen = 0;
        return false;
    }

    public static async Task WriteSuccessResponseAsync(
        Stream output,
        SemaphoreSlim writeLock,
        object? idVal,
        object? result,
        CancellationToken ct)
    {
        using var ms = new MemoryStream();
        using (var jw = new Utf8JsonWriter(ms))
        {
            jw.WriteStartObject();
            jw.WriteString("jsonrpc", "2.0");
            WriteIdProperty(jw, idVal);
            jw.WritePropertyName("result");
            JsonSerializer.Serialize(jw, result, JsonOptions);
            jw.WriteEndObject();
        }

        await WriteRawJsonFrameAsync(output, writeLock, ms.ToArray(), ct).ConfigureAwait(false);
    }

    public static async Task WriteErrorResponseObjectAsync(
        Stream output,
        SemaphoreSlim writeLock,
        object? idVal,
        int code,
        string message,
        CancellationToken ct)
    {
        using var ms = new MemoryStream();
        using (var jw = new Utf8JsonWriter(ms))
        {
            jw.WriteStartObject();
            jw.WriteString("jsonrpc", "2.0");
            WriteIdProperty(jw, idVal);
            jw.WriteStartObject("error");
            jw.WriteNumber("code", code);
            jw.WriteString("message", message);
            jw.WriteEndObject();
            jw.WriteEndObject();
        }
        await WriteRawJsonFrameAsync(output, writeLock, ms.ToArray(), ct).ConfigureAwait(false);
    }

    public static async Task WriteRawJsonFrameAsync(Stream output, SemaphoreSlim writeLock, byte[] body, CancellationToken ct)
    {
        byte[] header = Encoding.ASCII.GetBytes($"Content-Length: {body.Length}\r\n\r\n");
        await writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await output.WriteAsync(header, 0, header.Length, ct).ConfigureAwait(false);
            await output.WriteAsync(body, 0, body.Length, ct).ConfigureAwait(false);
            await output.FlushAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            writeLock.Release();
        }
    }

    private static void WriteIdProperty(Utf8JsonWriter jw, object? idVal)
    {
        if (idVal is long l) jw.WriteNumber("id", l);
        else if (idVal is double d) jw.WriteNumber("id", d);
        else if (idVal is string s) jw.WriteString("id", s);
        else jw.WriteNull("id");
    }
}
