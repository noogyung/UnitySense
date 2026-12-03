using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using UnityBrain.Daemon.Cache;

namespace UnityBrain.Daemon;

public static class DaemonEntry
{
    public static async Task<int> Main(string[] args)
    {
        using var stdin = Console.OpenStandardInput();
        using var stdout = Console.OpenStandardOutput();
        // Ensure no accidental Console.WriteLine corrupts stdio JSON-RPC framing
        Console.SetOut(Console.Error);

        string projectRoot = Directory.GetCurrentDirectory();
        string? cacheDir = null;
        bool oneShotIndex = false;

        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--project-root" && i + 1 < args.Length)
            {
                projectRoot = Path.GetFullPath(args[++i]);
            }
            else if (args[i] == "--cache-dir" && i + 1 < args.Length)
            {
                cacheDir = Path.GetFullPath(args[++i]);
            }
            else if (args[i] == "--oneshot-index")
            {
                oneShotIndex = true;
            }
        }

        cacheDir ??= Path.Combine(projectRoot, "Library", "UnityBrainCache");
        Directory.CreateDirectory(cacheDir);
        string cacheFilePath = Path.Combine(cacheDir, "asset-index.bin");

        using var cache = new BinaryIndexCache();
        if (oneShotIndex)
        {
            try
            {
                cache.BuildOrUpdateIndex(projectRoot, cacheFilePath, forceRebuild: false);
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[UnityBrain.Daemon] Initial index error: {ex.Message}");
                return 1;
            }
        }

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };

        using var server = new RpcServer(cache, projectRoot, cacheFilePath);
        cache.MarkIndexing();
        var initialIndexTask = Task.Run(async () =>
        {
            try
            {
                var rebuildResult = cache.BuildOrUpdateIndex(projectRoot, cacheFilePath, forceRebuild: false);
                await server.WaitForOutputReadyAsync(cts.Token).ConfigureAwait(false);
                try
                {
                    await server.SendNotificationAsync(
                        "index/ready",
                        new { state = "ready", indexedAssets = rebuildResult.IndexedAssets },
                        cts.Token).ConfigureAwait(false);
                }
                catch
                {
                    // Ignore errors if stream is already closed
                }
            }
            catch (OperationCanceledException)
            {
                // Shutdown requested before initial index completed
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[UnityBrain.Daemon] Initial index error: {ex.Message}");
            }
        }, cts.Token);

        await server.RunAsync(stdin, stdout, cts.Token).ConfigureAwait(false);
        cts.Cancel();
        try
        {
            await initialIndexTask.ConfigureAwait(false);
        }
        catch
        {
            // Ignore shutdown cancellation/errors from background initial index
        }
        return 0;
    }
}
