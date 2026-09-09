//
//  ShareViewController.swift
//  Closure iOS Share Extension
//
//  A Share Sheet target that captures the shared item (URL / text / image /
//  PDF) plus a one-line "why this matters" (the compose text field) and POSTs
//  it to your Closure capture daemon via CaptureClient.
//
//  The compose sheet's text IS the why. The endpoint is read from an App Group
//  UserDefaults so a companion container app (or the Shortcut path — see
//  README) can configure it; it falls back to the loopback default.
//

import Social
import UIKit
import UniformTypeIdentifiers

final class ShareViewController: SLComposeServiceViewController {

    // MARK: Configuration

    /// App Group shared with the (optional) container app. Must match the group
    /// you enable on both targets' Signing & Capabilities.
    private let appGroup = "group.com.closure.capture"
    private let endpointKey = "endpoint"
    private let defaultEndpoint = "http://127.0.0.1:8787"

    private var endpoint: URL {
        let defaults = UserDefaults(suiteName: appGroup)
        let raw = defaults?.string(forKey: endpointKey) ?? defaultEndpoint
        return URL(string: raw) ?? URL(string: defaultEndpoint)!
    }

    // MARK: Extracted item

    private var sharedURL: URL?
    private var sharedText: String?
    private var sharedTitle: String?
    private var mediaKind: CaptureKind = .text

    private let client = CaptureClient()

    // MARK: Lifecycle

    override func isContentValid() -> Bool {
        // The why is optional; we can always post what was shared.
        return true
    }

    override func presentationAnimationDidFinish() {
        loadSharedItem()
    }

    override func didSelectPost() {
        let why = contentText.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = CapturePayload(
            kind: mediaKind,
            url: sharedURL?.absoluteString,
            text: sharedText,
            why: why.isEmpty ? nil : why,
            title: sharedTitle
        )

        // Complete the request as soon as the POST is dispatched. iOS gives an
        // extension only a short window after didSelectPost; we don't block the
        // sheet on the network round-trip. Errors are logged, not surfaced,
        // because the host UI is already dismissing.
        client.capture(payload, to: endpoint) { result in
            switch result {
            case .success(let resp):
                NSLog("Closure: captured \(resp.id ?? "?") (deduped: \(resp.deduped ?? false))")
            case .failure(let error):
                NSLog("Closure: capture failed — \(error.localizedDescription)")
            }
        }

        extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
    }

    override func configurationItems() -> [Any]! {
        // Show the current endpoint as a (read-only) config row.
        guard let item = SLComposeSheetConfigurationItem() else { return [] }
        item.title = "Closure endpoint"
        item.value = endpoint.absoluteString
        item.tapHandler = { [weak self] in self?.popConfigurationViewController() }
        return [item]
    }

    // MARK: Extraction

    private func loadSharedItem() {
        guard
            let item = extensionContext?.inputItems.first as? NSExtensionItem,
            let providers = item.attachments
        else { return }

        // Title, when the host supplies one (e.g. a shared web page).
        if let attributed = item.attributedContentText {
            sharedTitle = attributed.string
        }

        for provider in providers {
            if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                mediaKind = .url
                provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { [weak self] value, _ in
                    if let url = value as? URL { self?.sharedURL = url }
                }
                return
            }
        }

        for provider in providers {
            if provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier) {
                mediaKind = .pdf
                provider.loadItem(forTypeIdentifier: UTType.pdf.identifier, options: nil) { [weak self] value, _ in
                    if let url = value as? URL { self?.sharedURL = url }
                }
                return
            }
            if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                mediaKind = .screenshot
                provider.loadItem(forTypeIdentifier: UTType.image.identifier, options: nil) { [weak self] value, _ in
                    if let url = value as? URL { self?.sharedURL = url }
                }
                return
            }
        }

        for provider in providers {
            if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                mediaKind = .text
                provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { [weak self] value, _ in
                    if let text = value as? String { self?.sharedText = text }
                }
                return
            }
        }
    }
}
