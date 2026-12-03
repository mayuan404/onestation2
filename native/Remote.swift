import Foundation

/// 远端文件浏览：不依赖 SFTP 协议栈，直接复用 ssh 执行远端命令。
/// 这样密码/密钥认证与终端完全一致，macOS 自带的 curl 不支持 sftp 也不影响。
enum Remote {
    struct Target {
        let host: String
        let port: Int
        let user: String
        let secretId: String?
        var mockLocal: Bool = false
    }

    struct Result {
        let out: Data
        let err: Data
        let code: Int32
    }

    static func quote(_ s: String) -> String {
        "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    /// 同一个目标复用一条底层连接：ControlMaster 让后续 ssh 直接走已有 socket，
    /// 避免每次列目录都付一次握手 + 认证的代价。
    static func controlPath(_ t: Target) -> String {
        let key = stableHash("\(t.user)@\(t.host):\(t.port)")
        return "/tmp/ws-ssh-\(key)"
    }

    static func controlOptions(_ t: Target) -> [String] {
        ["-o", "ControlMaster=auto", "-o", "ControlPath=\(controlPath(t))", "-o", "ControlPersist=300"]
    }

    private static func dest(_ t: Target) -> String {
        "\(t.user.isEmpty ? "root" : t.user)@\(t.host)"
    }

    private static func makeEnv(_ t: Target) -> ([String: String], Askpass?) {
        var env: [String: String] = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
        guard let sid = t.secretId, let pw = SSHSecrets.get(sid), let ap = Askpass.make(password: pw) else {
            return (env, nil)
        }
        for (k, v) in ap.env { env[k] = v }
        return (env, ap)
    }

    /// 串行地确保有一条常驻 master：并发调用时只有一个去建连，其余命令直接复用，
    /// 避免“ControlMaster=auto 并发竞争把 socket 删掉，结果每条命令都重新认证”。
    private static let masterLock = NSLock()

    private static func masterAlive(_ t: Target) -> Bool {
        let res = exec("/usr/bin/ssh",
                       ["-o", "ControlPath=\(controlPath(t))", "-O", "check", dest(t)],
                       env: ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"], stdin: nil, timeout: 8)
        return res.code == 0
    }

    @discardableResult
    static func ensureMaster(_ t: Target) -> Bool {
        masterLock.lock()
        defer { masterLock.unlock() }
        if masterAlive(t) { return true }
        let (env, ap) = makeEnv(t)
        defer { ap?.cleanup() }
        var args = ["-N", "-f",
                    "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=12",
                    "-o", "BatchMode=no",
                    "-o", "ControlMaster=yes", "-o", "ControlPath=\(controlPath(t))",
                    "-o", "ControlPersist=300"]
        if t.port > 0 && t.port != 22 { args += ["-p", String(t.port)] }
        args += [dest(t)]
        let res = exec("/usr/bin/ssh", args, env: env, stdin: nil, timeout: 25)
        return res.code == 0 || masterAlive(t)
    }

    static func warm(_ t: Target) -> [String: Any] {
        let start = Date()
        _ = ensureMaster(t)
        let res = run(t, command: "true", timeout: 20)
        return ["ok": res.code == 0, "ms": Int(Date().timeIntervalSince(start) * 1000)]
    }

    /// 组装一次远端命令的 ssh 调用（run / upload 共用，askpass 由调用方负责 cleanup）
    static func invocation(_ t: Target, command: String) -> (args: [String], env: [String: String], askpass: Askpass?) {
        var args = ["-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=12", "-o", "BatchMode=no"]
        args += controlOptions(t)
        if t.port > 0 && t.port != 22 { args += ["-p", String(t.port)] }
        args += ["\(t.user.isEmpty ? "root" : t.user)@\(t.host)", command]
        var env: [String: String] = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
        var ap: Askpass?
        if let sid = t.secretId, let pw = SSHSecrets.get(sid), let made = Askpass.make(password: pw) {
            for (k, v) in made.env { env[k] = v }
            ap = made
        }
        return (args, env, ap)
    }

    static func run(_ t: Target, command: String, stdin: Data? = nil, timeout: TimeInterval = 45) -> Result {
        if t.mockLocal {
            return exec("/bin/sh", ["-c", command], env: ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"],
                        stdin: stdin, timeout: timeout)
        }
        _ = ensureMaster(t)
        let inv = invocation(t, command: command)
        defer { inv.askpass?.cleanup() }
        return exec("/usr/bin/ssh", inv.args, env: inv.env, stdin: stdin, timeout: timeout)
    }

    private static func exec(_ program: String, _ args: [String], env: [String: String],
                             stdin: Data?, timeout: TimeInterval) -> Result {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: program)
        p.arguments = args
        var e = ProcessInfo.processInfo.environment
        for (k, v) in env { e[k] = v }
        p.environment = e

        let outPipe = Pipe(), errPipe = Pipe(), inPipe = Pipe()
        p.standardOutput = outPipe
        p.standardError = errPipe
        p.standardInput = inPipe

        do { try p.run() } catch {
            return Result(out: Data(), err: Data(error.localizedDescription.utf8), code: -1)
        }

        var outData = Data(), errData = Data()
        let group = DispatchGroup()
        group.enter()
        DispatchQueue.global().async {
            outData = outPipe.fileHandleForReading.readDataToEndOfFile()
            group.leave()
        }
        group.enter()
        DispatchQueue.global().async {
            errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            group.leave()
        }
        if let stdin {
            inPipe.fileHandleForWriting.write(stdin)
        }
        inPipe.fileHandleForWriting.closeFile()

        // 超时兜底：以前 timeout 参数没有真正生效，远端 grep/find 卡住会永远等
        let softKill = DispatchWorkItem {
            if p.isRunning { p.terminate() }
        }
        let hardKill = DispatchWorkItem {
            if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: softKill)
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout + 1.0, execute: hardKill)
        p.waitUntilExit()
        softKill.cancel()
        hardKill.cancel()
        group.wait()
        return Result(out: outData, err: errData, code: p.terminationStatus)
    }

    // MARK: - 解析 ls -la

    struct Entry {
        let name: String
        let isDir: Bool
        let size: Int
        let mtime: Double
        let mode: String
    }

    static func parseListing(_ text: String, dir: String) -> [Entry] {
        var out: [Entry] = []
        for raw in text.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            guard !line.isEmpty else { continue }
            let first = line.first!
            guard first == "-" || first == "d" || first == "l" else { continue }
            let parts = line.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
            // ls -la 最少 6 个定宽字段（权限/链接/属主/属组/大小/时间）+ 名称；
            // 用 --time-style=+%s 时时间是一个 epoch 字段，名称从第 7 段开始。
            guard parts.count >= 7, parts[0].count >= 10 else { continue }
            let perms = parts[0]
            let size = Int(parts[4]) ?? 0
            var nameStart = 8
            var mtime: Double = 0
            if let epoch = Double(parts[5]), epoch > 0, epoch < 4_102_444_800 {
                // epoch 时间样式：权限 链接 属主 属组 大小 epoch 名称…（名称是第 7 段，下标 6）
                nameStart = 6
                mtime = epoch
            } else {
                // 老格式：权限 链接 属主 属组 大小 月 日 时间/年份 名称…（至少 9 段）
                guard parts.count >= 9 else { continue }
            }
            guard parts.count > nameStart else { continue }
            var name = parts[nameStart...].joined(separator: " ")
            if perms.hasPrefix("l") {
                // 软链接：name -> target
                if let r = name.range(of: " -> ") { name = String(name[..<r.lowerBound]) }
            }
            if name == "." || name == ".." { continue }
            let isDir = perms.hasPrefix("d")
            out.append(Entry(name: name, isDir: isDir, size: size, mtime: mtime, mode: perms))
        }
        out.sort { a, b in
            if a.isDir != b.isDir { return a.isDir }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
        return out
    }

    static func list(_ t: Target, path: String) -> [String: Any] {
        // 先要 epoch 时间（用来显示「几天前」）；不支持的 ls 再退回普通格式
        var res = run(t, command: "LC_ALL=C ls -la --time-style=+%s \(quote(path)) 2>&1")
        if res.code != 0 {
            res = run(t, command: "LC_ALL=C ls -la \(quote(path)) 2>&1")
        }
        let text = String(data: res.out, encoding: .utf8) ?? ""
        if res.code != 0 {
            return ["error": text.isEmpty ? "无法列目录（退出码 \(res.code)）" : text.trimmingCharacters(in: .whitespacesAndNewlines)]
        }
        let entries = parseListing(text, dir: path).map { e -> [String: Any] in
            ["name": e.name, "isDir": e.isDir, "size": e.size, "mode": e.mode, "mtime": e.mtime]
        }
        return ["entries": entries]
    }

    /// 远端内容搜索：优先 ripgrep / git grep（快），最后才退回 find+grep（慢但通用）
    static func grep(_ t: Target, root: String, query: String, limit: Int, caseSensitive: Bool) -> [String: Any] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty { return ["hits": []] }
        let n = max(1, min(200, limit))
        let ci = caseSensitive ? "" : "-i "
        let cmd = "cd \(quote(root)) 2>/dev/null || exit 7; "
            + "if command -v rg >/dev/null 2>&1; then "
            + "rg --no-messages -n \(ci)-F --max-count 3 -- \(quote(q)) . ; "
            + "elif [ -d .git ]; then "
            + "git grep -n \(ci)-F -e \(quote(q)) -- . ; "
            + "else LC_ALL=C grep -rn \(ci)-F -m 3 -I --exclude-dir=.git --exclude-dir=node_modules -- \(quote(q)) . ; "
            + "fi 2>/dev/null | head -n \(n)"
        let res = run(t, command: cmd, timeout: 20)
        let text = String(data: res.out, encoding: .utf8) ?? ""
        if res.code != 0 && text.isEmpty {
            let err = String(data: res.err, encoding: .utf8) ?? ""
            return ["error": err.isEmpty ? "远端搜索失败（退出码 \(res.code)）" : err.trimmingCharacters(in: .whitespacesAndNewlines), "hits": []]
        }
        var hits: [[String: Any]] = []
        for raw in text.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            guard let colon1 = line.firstIndex(of: ":") else { continue }
            let relRaw = String(line[line.startIndex..<colon1])
            let rest = line[line.index(after: colon1)...]
            guard let colon2 = rest.firstIndex(of: ":") else { continue }
            let lineNo = Int(rest[rest.startIndex..<colon2]) ?? 0
            let content = String(rest[rest.index(after: colon2)...])
            let rel = relRaw.hasPrefix("./") ? String(relRaw.dropFirst(2)) : relRaw
            if rel.isEmpty { continue }
            hits.append(["rel": rel, "line": lineNo, "text": String(content.prefix(160))])
            if hits.count >= n { break }
        }
        return ["hits": hits]
    }

    /// 远程文件名搜索：只跑 find，不扫内容，避免大仓库 grep 慢到不可用。
    static func search(_ t: Target, root: String, query: String, limit: Int, caseSensitive: Bool) -> [String: Any] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty { return ["hits": []] }
        var escaped = ""
        for ch in q {
            if "*?[]\\".contains(ch) { escaped.append("\\") }
            escaped.append(ch)
        }
        let pattern = "*\(escaped)*"
        let opt = caseSensitive ? "-name" : "-iname"
        let n = max(1, min(200, limit))
        let cmd = "cd \(quote(root)) 2>/dev/null || exit 7; LC_ALL=C find . -type f -not -path './.git/*' \(opt) \(quote(pattern)) -print 2>/dev/null | head -n \(n)"
        let res = run(t, command: cmd, timeout: 12)
        let text = String(data: res.out, encoding: .utf8) ?? ""
        if res.code != 0 && text.isEmpty {
            let err = String(data: res.err, encoding: .utf8) ?? ""
            return ["error": err.isEmpty ? "远端搜索失败（退出码 \(res.code)）" : err.trimmingCharacters(in: .whitespacesAndNewlines), "hits": []]
        }
        var hits: [[String: Any]] = []
        for raw in text.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            let rel = line.hasPrefix("./") ? String(line.dropFirst(2)) : line
            if rel.isEmpty { continue }
            let name = (rel as NSString).lastPathComponent
            hits.append(["rel": rel, "name": name])
            if hits.count >= n { break }
        }
        return ["hits": hits]
    }

    /// 下载：流式读 ssh stdout → 本地 .part，成功才改名成目标文件。
    /// 失败/取消只删 .part，绝不留半截文件，也不动已存在的同名文件。
    static func download(_ t: Target, path: String, to: String, transferId: String? = nil) -> [String: Any] {
        var total = 0
        if !t.mockLocal {
            let st = run(t, command: "stat -c '%s' \(quote(path)) 2>/dev/null || stat -f '%z' \(quote(path))", timeout: 30)
            total = Int((String(data: st.out, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
        }
        if t.mockLocal {
            let res = run(t, command: "LC_ALL=C cat -- \(quote(path))", timeout: 300)
            if res.code != 0 { return ["error": String(data: res.err, encoding: .utf8) ?? "下载失败"] }
            do {
                try FileManager.default.createDirectory(atPath: (to as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
                try res.out.write(to: URL(fileURLWithPath: to))
                if let id = transferId {
                    API.shared.bridge?.emit("remote.downloadProgress", ["id": id, "received": res.out.count, "total": res.out.count])
                }
                return ["path": to, "bytes": res.out.count]
            } catch { return ["error": "写入失败：\(error.localizedDescription)"] }
        }

        let tmp = to + ".onestation2-part"
        try? FileManager.default.createDirectory(atPath: (to as NSString).deletingLastPathComponent,
                                                 withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: tmp, contents: nil)
        guard let fh = FileHandle(forWritingAtPath: tmp) else { return ["error": "无法写入本地文件"] }

        _ = ensureMaster(t)
        let inv = invocation(t, command: "LC_ALL=C cat -- \(quote(path))")
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/ssh")
        p.arguments = inv.args
        var env = ProcessInfo.processInfo.environment
        for (k, v) in inv.env { env[k] = v }
        p.environment = env
        let outPipe = Pipe(), errPipe = Pipe()
        p.standardOutput = outPipe
        p.standardError = errPipe
        p.standardInput = Pipe()
        do {
            try p.run()
        } catch {
            inv.askpass?.cleanup()
            try? FileManager.default.removeItem(atPath: tmp)
            return ["error": error.localizedDescription]
        }
        if let id = transferId { trackTransfer(id, p) }

        let emit: (Int) -> Void = { received in
            guard let id = transferId else { return }
            DispatchQueue.main.async {
                API.shared.bridge?.emit("remote.downloadProgress", ["id": id, "received": received, "total": total])
            }
        }
        emit(0)

        var received = 0
        var lastEmit = Date.distantPast
        let reader = outPipe.fileHandleForReading
        while true {
            let chunk = reader.availableData
            if chunk.isEmpty { break }
            do { try fh.write(contentsOf: chunk) } catch { break }
            received += chunk.count
            let now = Date()
            if now.timeIntervalSince(lastEmit) > 0.12 {
                lastEmit = now
                emit(received)
            }
        }
        try? fh.close()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        if let id = transferId { untrackTransfer(id) }
        inv.askpass?.cleanup()
        emit(received)

        let complete = p.terminationStatus == 0 && (total == 0 || received == total)
        guard complete else {
            try? FileManager.default.removeItem(atPath: tmp)
            let msg = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return ["error": msg.isEmpty ? (p.terminationStatus == 0 ? "下载不完整，已清理" : "下载已取消") : msg]
        }
        do {
            if FileManager.default.fileExists(atPath: to) {
                try FileManager.default.removeItem(atPath: to)
            }
            try FileManager.default.moveItem(atPath: tmp, toPath: to)
        } catch {
            try? FileManager.default.removeItem(atPath: tmp)
            return ["error": "写入失败：\(error.localizedDescription)"]
        }
        return ["path": to, "bytes": received]
    }

    // ---------- 上传：流式 + 进度 ----------
    private static let transferLock = NSLock()
    private static var runningTransfers: [String: Process] = [:]

    static func cancelTransfer(_ id: String) {
        transferLock.lock()
        let p = runningTransfers[id]
        transferLock.unlock()
        p?.terminate()
    }

    private static func trackTransfer(_ id: String, _ p: Process) {
        transferLock.lock(); runningTransfers[id] = p; transferLock.unlock()
    }

    private static func untrackTransfer(_ id: String) {
        transferLock.lock(); runningTransfers.removeValue(forKey: id); transferLock.unlock()
    }

    /// 上传时的临时远端文件：先写 .part，成功后再 mv 覆盖目标，
    /// 这样上传失败/取消不会毁掉远端已有的同名文件。
    private static func partPath(_ path: String) -> String { path + ".onestation2-part" }

    final class Counter: @unchecked Sendable {
        private let lock = NSLock()
        private var total = 0
        func add(_ n: Int) -> Int { lock.lock(); total += n; let v = total; lock.unlock(); return v }
        var value: Int { lock.lock(); let v = total; lock.unlock(); return v }
    }

    static func upload(_ t: Target, localPath: String, to remotePath: String, uploadId: String? = nil) -> [String: Any] {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: localPath),
              let total = (attrs[.size] as? NSNumber)?.intValue else {
            return ["error": "本地文件不存在"]
        }
        // 小文件 / mock 走原来的整块写，省一次进程管理
        if t.mockLocal || total < 1 * 1024 * 1024 {
            guard let data = FileManager.default.contents(atPath: localPath) else {
                return ["error": "本地文件不存在"]
            }
            let res = run(t, command: "cat > \(quote(remotePath))", stdin: data, timeout: 300)
            if res.code != 0 {
                return ["error": String(data: res.err, encoding: .utf8) ?? "上传失败"]
            }
            if let id = uploadId {
                API.shared.bridge?.emit("remote.uploadProgress", ["id": id, "sent": data.count, "total": data.count])
            }
            return ["ok": true, "bytes": data.count]
        }

        guard let fh = FileHandle(forReadingAtPath: localPath) else {
            return ["error": "本地文件不存在"]
        }
        _ = ensureMaster(t)
        let tmpPath = partPath(remotePath)
        // 只写 .part：mv 必须由客户端在「确认字节数完整」之后再做。
        // 否则取消时本地 ssh 被杀，远端 cat 收到 EOF 会正常退出 0，
        // 命令里的 && mv 就会把半截文件覆盖到目标上（实测踩过）。
        let inv = invocation(t, command: "cat > \(quote(tmpPath))")
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/ssh")
        p.arguments = inv.args
        var env = ProcessInfo.processInfo.environment
        for (k, v) in inv.env { env[k] = v }
        p.environment = env
        let inPipe = Pipe(), errPipe = Pipe()
        p.standardInput = inPipe
        p.standardError = errPipe
        p.standardOutput = Pipe()
        do {
            try p.run()
        } catch {
            inv.askpass?.cleanup()
            return ["error": error.localizedDescription]
        }
        if let id = uploadId { trackTransfer(id, p) }

        let sentBytes = Counter()
        let emit: (Int) -> Void = { sent in
            guard let id = uploadId else { return }
            DispatchQueue.main.async {
                API.shared.bridge?.emit("remote.uploadProgress", ["id": id, "sent": sent, "total": total])
            }
        }
        emit(0)

        DispatchQueue.global().async {
            let chunk = 256 * 1024
            var sent = 0
            var lastEmit = Date.distantPast
            while p.isRunning {
                let data = fh.readData(ofLength: chunk)
                if data.isEmpty { break }
                do { try inPipe.fileHandleForWriting.write(contentsOf: data) } catch { break }
                sent += data.count
                _ = sentBytes.add(data.count)
                let now = Date()
                if now.timeIntervalSince(lastEmit) > 0.12 {
                    lastEmit = now
                    emit(sent)
                }
            }
            fh.closeFile()
            try? inPipe.fileHandleForWriting.close()
            emit(sent)
        }

        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        if let id = uploadId { untrackTransfer(id) }
        inv.askpass?.cleanup()
        // 只要没有完整传完（取消、断线、读本地失败），一律清理远端临时文件
        let complete = p.terminationStatus == 0 && sentBytes.value >= total
        guard complete else {
            _ = run(t, command: "rm -f \(quote(tmpPath)) 2>/dev/null", timeout: 20)
            let msg = String(data: errData, encoding: .utf8) ?? ""
            return ["error": msg.isEmpty ? (p.terminationStatus == 0 ? "上传不完整，已清理" : "上传已取消") : msg]
        }
        // 完整收齐后才落盘：失败了目标文件保持原样
        let mv = run(t, command: "mv -f \(quote(tmpPath)) \(quote(remotePath)) 2>&1", timeout: 30)
        if mv.code != 0 {
            _ = run(t, command: "rm -f \(quote(tmpPath)) 2>/dev/null", timeout: 20)
            return ["error": String(data: mv.out, encoding: .utf8) ?? "重命名失败"]
        }
        return ["ok": true, "bytes": total]
    }

    static func mkdir(_ t: Target, path: String) -> [String: Any] {
        let res = run(t, command: "mkdir -p \(quote(path)) 2>&1")
        return res.code == 0 ? ["ok": true] : ["error": String(data: res.out, encoding: .utf8) ?? "创建失败"]
    }

    static func remove(_ t: Target, path: String) -> [String: Any] {
        let res = run(t, command: "rm -rf \(quote(path)) 2>&1")
        return res.code == 0 ? ["ok": true] : ["error": String(data: res.out, encoding: .utf8) ?? "删除失败"]
    }

    static func rename(_ t: Target, from: String, to: String) -> [String: Any] {
        let res = run(t, command: "mv \(quote(from)) \(quote(to)) 2>&1")
        return res.code == 0 ? ["ok": true] : ["error": String(data: res.out, encoding: .utf8) ?? "重命名失败"]
    }
}
