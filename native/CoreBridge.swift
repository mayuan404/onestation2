import Foundation

/// 可选内核：把纯本地的 fs.* 操作转交给 Rust 进程（`onestation2-core`）。
///
/// 设计原则：
///   - **默认关闭**，用环境变量 `ONESTATION_CORE=1` 或 Application Support/onestation2/dev.json
///     里的 `{"core": "1"}` 打开；关着的时候行为和原来完全一致。
///   - 任何异常（二进制缺失、超时、返回错误、路径落在加密目录或远端）都返回 nil，
///     调用方继续走 Swift 实现 —— 也就是「Rust 只在它真的答得上来的时候接管」。
///   - 协议是 NDJSON：一行一个 JSON 对象，与 core/src/rpc.rs 对应。
final class CoreBridge {
    static let shared = CoreBridge()

    private var process: Process?
    private var stdinHandle: FileHandle?
    private var buffer = Data()
    private var results: [Int: Any] = [:]
    private var waiters: [Int: DispatchSemaphore] = [:]
    private let lock = NSLock()
    private var seq = 0
    private(set) var available = false

    /// 单次调用的阻塞上限。fs.list 在热点目录上通常 <10ms；
    /// 超过这个时间说明内核那边出问题了，直接回落到 Swift 实现。
    private let timeout: TimeInterval = 0.8

    private init() {}

    /// 打开后每次内核接手都会写一行日志，验证「到底有没有走 Rust」用
    static var trace: Bool { devValue("ONESTATION_CORE_LOG") == "1" }

    static func enabled() -> Bool {
        devValue("ONESTATION_CORE") == "1" || devValue("core") == "1"
    }

    private func binaryPath() -> String? {
        if let p = ProcessInfo.processInfo.environment["ONESTATION_CORE_BIN"], !p.isEmpty {
            return FileManager.default.isExecutableFile(atPath: p) ? p : nil
        }
        if let bundled = Bundle.main.resourceURL?
            .appendingPathComponent("core/onestation2-core").path,
           FileManager.default.isExecutableFile(atPath: bundled) {
            return bundled
        }
        // 开发态：直接跑仓库里的 release 产物，省得每次 build.sh
        let dev = NSHomeDirectory() + "/up/code/repos/onestation2/core/target/release/onestation2-core"
        return FileManager.default.isExecutableFile(atPath: dev) ? dev : nil
    }

    @discardableResult
    func startIfEnabled() -> Bool {
        guard CoreBridge.enabled() else { return false }
        return start()
    }

    @discardableResult
    func start() -> Bool {
        guard process == nil, let path = binaryPath() else { return false }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        let inPipe = Pipe()
        let outPipe = Pipe()
        p.standardInput = inPipe
        p.standardOutput = outPipe
        p.standardError = FileHandle.nullDevice
        outPipe.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            if d.isEmpty { return }
            self?.consume(d)
        }
        do {
            try p.run()
        } catch {
            appLog("CORE 启动失败: \(error.localizedDescription)")
            return false
        }
        process = p
        stdinHandle = inPipe.fileHandleForWriting
        available = true
        appLog("CORE 已启动: \(path)")
        return true
    }

    func stop() {
        stdinHandle?.closeFile()
        process?.terminate()
        process = nil
        stdinHandle = nil
        available = false
    }

    /// 把内核的一行结果分发给等待中的调用
    private func consume(_ data: Data) {
        var ready: [DispatchSemaphore] = []
        lock.lock()
        buffer.append(data)
        while let idx = buffer.firstIndex(of: 0x0A) {
            let line = buffer.subdata(in: buffer.startIndex..<idx)
            buffer.removeSubrange(buffer.startIndex...idx)
            if line.isEmpty { continue }
            guard let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { continue }
            if obj["ready"] != nil { continue }
            // 事件（没有 id/int）：直接转给前端，和 Swift 版的 emit 语义一致
            if let event = obj["event"] as? String {
                var payload = obj
                payload.removeValue(forKey: "event")
                if CoreBridge.trace { appLog("CORE 事件 \(event)") }
                DispatchQueue.main.async {
                    API.shared.bridge?.emit(event, payload)
                }
                continue
            }
            guard let id = obj["id"] as? Int else { continue }
            if let err = obj["error"] {
                results[id] = ["__coreError": err]
            } else {
                results[id] = obj["result"] ?? NSNull()
            }
            if let sem = waiters[id] {
                waiters[id] = nil
                ready.append(sem)
            }
        }
        lock.unlock()
        for sem in ready { sem.signal() }
    }

    /// 同步调用。返回 nil 表示「不要用我这次的结果」，调用方应回落到 Swift 实现。
    func tryHandle(_ method: String, _ params: [String: Any]) -> Any? {
        guard available, let stdinHandle else { return nil }
        let sem = DispatchSemaphore(value: 0)
        lock.lock()
        seq += 1
        let id = seq
        waiters[id] = sem
        lock.unlock()

        let req: [String: Any] = ["id": id, "method": method, "params": params]
        guard var data = try? JSONSerialization.data(withJSONObject: req) else { return nil }
        data.append(0x0A)
        do {
            try stdinHandle.write(contentsOf: data)
        } catch {
            lock.lock(); waiters[id] = nil; lock.unlock()
            return nil
        }

        if sem.wait(timeout: .now() + timeout) == .timedOut {
            lock.lock(); waiters[id] = nil; lock.unlock()
            appLog("CORE 超时: \(method)")
            return nil
        }

        lock.lock()
        let res = results.removeValue(forKey: id)
        lock.unlock()
        if let dict = res as? [String: Any], dict["__coreError"] != nil {
            return nil // 内核报错就回落，不让前端看到两套错误语义
        }
        return res
    }
}
