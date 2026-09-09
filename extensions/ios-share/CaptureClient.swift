//
//  CaptureClient.swift
//  Closure iOS Share Extension
//
//  A tiny, dependency-free URLSession JSON client for the Closure capture
//  daemon's `POST {endpoint}/capture` contract. Shared by the Share Extension
//  and (if you build one) the container app.
//
//  Contract (must match the `closure daemon` HTTP server exactly):
//
//    POST {endpoint}/capture
//    Content-Type: application/json
//    { "kind", "url", "text", "why", "harness", "os", "title", "author" }
//
//    kind ∈ url | text | screenshot | pdf   (maps to source.medium)
//    harness = "ios-share"
//
//    200 { "ok": true, "id": "...", "deduped": false, "tier": "inbox",
//          "warnings": [] }
//
//  Only `kind` is required on the way out; every other field is optional and
//  is omitted from the JSON body when nil (Swift's synthesized Codable drops
//  nil Optionals), which keeps the payload tight and matches what the daemon's
//  normalizer expects.
//

import Foundation

// MARK: - Wire types

/// The kind of thing the Share Sheet handed us. Raw values are the exact
/// strings the daemon's `Source.kind` accepts. Note that the daemon's own
/// `SourceKind` is broader (it also knows `selection`, `tweet`); the share
/// extension only ever produces these four.
enum CaptureKind: String, Codable {
    case url
    case text
    case screenshot
    case pdf
}

/// The JSON body of a `POST /capture` request.
///
/// All fields but `kind` are optional. Because they are `Optional`, the
/// synthesized encoder omits any that are `nil` rather than emitting
/// `"field": null`, so a URL capture with no note sends just `{ "kind", "url",
/// "app" }`.
struct CapturePayload: Codable {
    /// Media type hint: one of `url | text | screenshot | pdf`. The daemon maps
    /// this to `source.medium`.
    var kind: CaptureKind
    /// Canonical URL of the shared item, if any. For screenshots/PDFs shared
    /// as a reference this may be a `file://` URL or absent.
    var url: String?
    /// Selected / shared plain text, if any.
    var text: String?
    /// The single line from the user — "why this matters". The compose sheet's
    /// text field. Optional but it is the most valuable byte in the system.
    var why: String?
    /// The harness that produced this capture. `"ios-share"` here.
    var harness: String?
    /// OS provenance. `"ios"` (or `"ipados"`).
    var os: String?
    /// Human title of the source (e.g. the page title), if known.
    var title: String?
    /// Author / handle of the source, if known.
    var author: String?

    init(
        kind: CaptureKind,
        url: String? = nil,
        text: String? = nil,
        why: String? = nil,
        harness: String? = "ios-share",
        os: String? = "ios",
        title: String? = nil,
        author: String? = nil
    ) {
        self.kind = kind
        self.url = url
        self.text = text
        self.why = why
        self.harness = harness
        self.os = os
        self.title = title
        self.author = author
    }
}

/// The daemon's `200` response to `POST /capture`.
struct CaptureResponse: Codable {
    /// Always true on a successful capture.
    let ok: Bool
    /// Short content id of the stored record (16 hex chars). Absent only on
    /// an error the daemon still returns 200 for — normally present.
    let id: String?
    /// True when the normalized content already existed (idempotence fired).
    let deduped: Bool?
    /// Which tier the record landed in (`inbox` for fresh captures).
    let tier: String?
    /// Non-fatal warnings from normalization (e.g. "no readable body").
    let warnings: [String]?
}

// MARK: - Errors

/// Failure modes the client surfaces to the caller.
enum CaptureError: LocalizedError {
    /// The configured endpoint could not be turned into a `/capture` URL.
    case invalidEndpoint(String)
    /// The response was not an HTTP response, or carried no body.
    case noResponse
    /// The server answered with a non-2xx status. Carries the status code and
    /// any body text for display/logging.
    case httpStatus(code: Int, body: String)
    /// The 2xx body could not be decoded as `CaptureResponse`.
    case decoding(underlying: Error)
    /// The transport itself failed (offline, DNS, TLS, timeout, …).
    case transport(underlying: Error)

    var errorDescription: String? {
        switch self {
        case let .invalidEndpoint(s):
            return "Invalid Closure endpoint: \(s)"
        case .noResponse:
            return "No response from the Closure daemon."
        case let .httpStatus(code, body):
            let detail = body.isEmpty ? "" : " — \(body)"
            return "Closure daemon returned HTTP \(code)\(detail)"
        case let .decoding(underlying):
            return "Could not read the daemon's response: \(underlying.localizedDescription)"
        case let .transport(underlying):
            return "Could not reach the Closure daemon: \(underlying.localizedDescription)"
        }
    }
}

// MARK: - Client

/// A minimal JSON POST helper around `URLSession`. Stateless and cheap to
/// construct; hold one per call or one shared instance, either is fine.
struct CaptureClient {

    /// The session used for requests. Injectable for tests; defaults to a
    /// short-timeout ephemeral session so a captured note never lingers on
    /// disk and a dead LAN address fails fast instead of hanging the sheet.
    let session: URLSession

    init(session: URLSession? = nil) {
        if let session = session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 12
            config.timeoutIntervalForResource = 20
            config.waitsForConnectivity = false
            self.session = URLSession(configuration: config)
        }
    }

    /// POST `payload` to `{endpoint}/capture` and hand back the decoded
    /// response (or an error) on an arbitrary background queue.
    ///
    /// - Parameters:
    ///   - payload: the capture to send.
    ///   - endpoint: the daemon base URL, e.g. `http://192.168.1.24:8787`.
    ///     The `/capture` path is appended here; pass the base, not the full
    ///     path.
    ///   - completion: called exactly once, on `URLSession`'s delegate queue.
    ///     Marshal to the main queue yourself before touching UI.
    func capture(
        _ payload: CapturePayload,
        to endpoint: URL,
        completion: @escaping (Result<CaptureResponse, Error>) -> Void
    ) {
        // Append the /capture path to whatever base the user configured. Using
        // appendingPathComponent (rather than string concatenation) keeps a
        // trailing slash on the base from producing a double slash.
        let captureURL = endpoint.appendingPathComponent("capture")

        var request = URLRequest(url: captureURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        do {
            request.httpBody = try JSONEncoder().encode(payload)
        } catch {
            completion(.failure(CaptureError.decoding(underlying: error)))
            return
        }

        let task = session.dataTask(with: request) { data, response, error in
            if let error = error {
                completion(.failure(CaptureError.transport(underlying: error)))
                return
            }

            guard let http = response as? HTTPURLResponse else {
                completion(.failure(CaptureError.noResponse))
                return
            }

            let body = data ?? Data()

            guard (200...299).contains(http.statusCode) else {
                let text = String(data: body, encoding: .utf8) ?? ""
                completion(.failure(CaptureError.httpStatus(code: http.statusCode, body: text)))
                return
            }

            do {
                let decoded = try JSONDecoder().decode(CaptureResponse.self, from: body)
                completion(.success(decoded))
            } catch {
                completion(.failure(CaptureError.decoding(underlying: error)))
            }
        }
        task.resume()
    }
}
