import Darwin
import Foundation
import YanmoNative

enum McpStdioProxy {
    private struct DiscoveryInfo {
        let url: URL
        let token: String
        let pid: Int32
    }

    private static let offlineMessage =
        "言墨未运行或未开启 Agent MCP 接入。请先启动言墨，并在「设置 → Agent 接入」中开启服务。"

    private static let loopbackSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary = [:]
        cfg.urlCache = nil
        cfg.httpShouldSetCookies = false
        cfg.timeoutIntervalForRequest = 30
        return URLSession(configuration: cfg)
    }()

    static func run() {
        signal(SIGPIPE, SIG_IGN)
        let discoveryURL = resolveDiscoveryURL()

        BridgeInput.readLines { line in
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, let requestData = trimmed.data(using: .utf8) else { return }

            let parsedObj = (try? JSONSerialization.jsonObject(with: requestData)) as? [String: Any]
            let requestId = parsedObj?["id"]

            guard let discovery = loadDiscovery(from: discoveryURL),
                  kill(discovery.pid, 0) == 0 || errno == EPERM else {
                if let requestId {
                    writeJsonRpcError(id: requestId, code: -32001, message: offlineMessage)
                }
                return
            }

            var request = URLRequest(url: discovery.url)
            request.httpMethod = "POST"
            request.timeoutInterval = 30
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            request.setValue("Bearer \(discovery.token)", forHTTPHeaderField: "Authorization")
            request.httpBody = requestData

            let semaphore = DispatchSemaphore(value: 0)
            var responseStatus = 0
            var responseData: Data?
            var responseError: Error?

            let task = loopbackSession.dataTask(with: request) { data, response, error in
                responseStatus = (response as? HTTPURLResponse)?.statusCode ?? 0
                responseData = data
                responseError = error
                semaphore.signal()
            }
            task.resume()
            semaphore.wait()

            if responseError != nil || responseStatus == 0 {
                if let requestId {
                    writeJsonRpcError(id: requestId, code: -32001, message: offlineMessage)
                }
                return
            }

            if responseStatus == 202 {
                return
            }

            if let body = responseData, !body.isEmpty {
                if responseStatus >= 200 && responseStatus < 300 {
                    writeCompactLine(body)
                    return
                }
                if let errObj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                   errObj["jsonrpc"] as? String == "2.0" {
                    writeCompactLine(body)
                    return
                }
            }

            if let requestId {
                let msg = responseStatus == 401
                    ? "言墨 MCP 认证令牌已失效，请重启代理或检查言墨服务状态。"
                    : "言墨 MCP 请求失败（HTTP \(responseStatus)）。"
                writeJsonRpcError(id: requestId, code: -32001, message: msg)
            }
        }
    }

    private static func writeCompactLine(_ body: Data) {
        if !body.contains(10) {
            writeLine(body)
            return
        }
        if let obj = try? JSONSerialization.jsonObject(with: body),
           let compact = try? JSONSerialization.data(withJSONObject: obj, options: .withoutEscapingSlashes) {
            writeLine(compact)
        } else {
            writeLine(body)
        }
    }

    private static func resolveDiscoveryURL() -> URL {
        if let customDir = ProcessInfo.processInfo.environment["YANMO_DATA_DIR"], !customDir.isEmpty {
            return URL(fileURLWithPath: customDir).appendingPathComponent("mcp.json")
        }
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return appSupport.appendingPathComponent("Yanmo/electron/mcp.json")
    }

    private static func loadDiscovery(from url: URL) -> DiscoveryInfo? {
        guard let data = try? Data(contentsOf: url),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let urlString = json["url"] as? String,
              let endpoint = URL(string: urlString),
              let scheme = endpoint.scheme?.lowercased(), scheme == "http",
              let host = endpoint.host?.lowercased(), host == "127.0.0.1" || host == "localhost",
              let token = json["token"] as? String, !token.isEmpty,
              let pidNum = json["pid"] as? NSNumber else {
            return nil
        }
        let pid = pidNum.int32Value
        guard pid > 0 else { return nil }
        return DiscoveryInfo(url: endpoint, token: token, pid: pid)
    }

    private static func writeJsonRpcError(id: Any, code: Int, message: String) {
        let payload: [String: Any] = [
            "jsonrpc": "2.0",
            "id": id,
            "error": [
                "code": code,
                "message": message,
            ],
        ]
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload, options: .withoutEscapingSlashes) else { return }
        writeLine(data)
    }

    private static func writeLine(_ data: Data) {
        try? FileHandle.standardOutput.write(contentsOf: data)
        try? FileHandle.standardOutput.write(contentsOf: Data([10]))
    }
}
