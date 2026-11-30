using System.Text;

namespace OneStation2;

/// <summary>应用数据目录、日志、示例文档。</summary>
internal static class AppPaths
{
    private static readonly object LogLock = new();

    public static string Home { get; } =
        PathUtil.ToJs(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));

    /// <summary>%APPDATA%\onestation2，等价于 macOS 的 Application Support。</summary>
    public static string Support { get; } = InitSupport();

    public static string Logs { get; } = InitLogs();

    public static string LogFile { get; } = Path.Combine(Logs, "onestation2.log");

    public static string WebRoot { get; } = FindWebRoot();

    private static string InitSupport()
    {
        var root = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var dir = Path.Combine(root, "onestation2");
        var old = Path.Combine(root, "SuperWorkStation");
        try
        {
            // 从旧版本目录搬一次：新目录为空、旧目录有内容时才动
            var isEmpty = !Directory.Exists(dir) || !Directory.EnumerateFileSystemEntries(dir).Any();
            if (isEmpty && Directory.Exists(old) && Directory.EnumerateFileSystemEntries(old).Any())
            {
                Directory.CreateDirectory(dir);
                foreach (var entry in Directory.EnumerateFileSystemEntries(old))
                {
                    var target = Path.Combine(dir, Path.GetFileName(entry));
                    if (Directory.Exists(entry)) Directory.Move(entry, target);
                    else File.Move(entry, target, overwrite: false);
                }
            }
        }
        catch { /* 迁移失败就按全新目录跑，不阻断启动 */ }
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static string InitLogs()
    {
        var dir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "onestation2", "logs");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static string FindWebRoot()
    {
        var baseDir = AppContext.BaseDirectory;
        var web = Path.Combine(baseDir, "web");
        return Directory.Exists(web) ? web : baseDir;
    }

    private static readonly object SamplesLock = new();
    private static string? _samplesPath;

    /// <summary>把内置 samples 复制到用户目录，只补缺失文件；并发调用只做一次。</summary>
    public static string EnsureSamples()
    {
        lock (SamplesLock)
        {
            if (_samplesPath is not null) return _samplesPath;
            var src = Path.Combine(AppContext.BaseDirectory, "samples");
            var dest = Path.Combine(Support, "samples");
            if (!Directory.Exists(src))
            {
                _samplesPath = Directory.Exists(dest) ? PathUtil.ToJs(dest) : "";
                return _samplesPath;
            }
            Directory.CreateDirectory(dest);
            foreach (var file in Directory.EnumerateFiles(src, "*", SearchOption.AllDirectories))
            {
                var rel = Path.GetRelativePath(src, file);
                var target = Path.Combine(dest, rel);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                if (File.Exists(target)) continue;
                try
                {
                    File.Copy(file, target);
                }
                catch (IOException)
                {
                    // 另一个线程刚好复制过，忽略
                }
            }
            _samplesPath = PathUtil.ToJs(dest);
            return _samplesPath;
        }
    }

    public static void Log(string line)
    {
        try
        {
            lock (LogLock)
            {
                var stamp = DateTimeOffset.Now.ToString("yyyy-MM-ddTHH:mm:ssK");
                File.AppendAllText(LogFile, $"[{stamp}] {line}{Environment.NewLine}", Encoding.UTF8);
                // 超过 8MB 就轮换一次，避免长跑把盘写满
                var info = new FileInfo(LogFile);
                if (info.Exists && info.Length > 8 * 1024 * 1024)
                {
                    var old = LogFile + ".1";
                    if (File.Exists(old)) File.Delete(old);
                    File.Move(LogFile, old);
                }
            }
        }
        catch
        {
            // 日志失败不能影响主流程
        }
    }
}
