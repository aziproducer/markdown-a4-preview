const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const markdownIt = require('markdown-it');
const hljs = require('highlight.js');

let markdownItCheckbox = createMarkdownItCheckboxFallback;
try {
    markdownItCheckbox = require('markdown-it-checkbox');
} catch (_) {
    // Keep the preview bootable even if the packaged extension misses this dependency.
}

const PAGE_BREAK_TAG = '<div style="page-break-before: always;"></div>';
const PAGE_BREAK_STYLE_LINE_REGEX = /^<div\s+style=(?:"|')page-break-(?:before|after):\s*always;?(?:"|')\s*>\s*<\/div>$/i;
const PAGE_BREAK_CLASS_LINE_REGEX = /^<div\s+class=(?:"|')page(?:"|')\s*\/?>\s*(<\/div>)?$/i;
const PAGE_BREAK_REGEX = /\n?<div\s+style=(?:"|')page-break-(?:before|after):\s*always;?(?:"|')\s*>\s*<\/div>\n?/gi;
const PAGE_BREAK_CLASS_REGEX = /\n?<div\s+class=(?:"|')page(?:"|')\s*\/?>\s*(<\/div>)?\n?/gi;

/** @type {vscode.WebviewPanel | undefined} */
let currentPanel = undefined;
/** @type {vscode.TextDocument | undefined} */
let trackedDocument = undefined;
/** @type {vscode.Selection | undefined} */
let trackedSelection = undefined;

function getWorkspaceRootPath(document) {
    return vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ||
           vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function getConfigUpdateTarget(key, document) {
    const config = vscode.workspace.getConfiguration('markdown-pdf', document?.uri);
    const inspected = config.inspect(key);
    if (inspected?.workspaceFolderValue !== undefined) {
        return vscode.ConfigurationTarget.WorkspaceFolder;
    }
    if (inspected?.workspaceValue !== undefined) {
        return vscode.ConfigurationTarget.Workspace;
    }
    if (inspected?.globalValue !== undefined) {
        return vscode.ConfigurationTarget.Global;
    }

    if (document && vscode.workspace.getWorkspaceFolder(document.uri)) {
        return vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 1
            ? vscode.ConfigurationTarget.WorkspaceFolder
            : vscode.ConfigurationTarget.Workspace;
    }

    return vscode.ConfigurationTarget.Global;
}

function splitResourceReference(reference) {
    const match = String(reference).match(/^([^?#]*)([?#].*)?$/);
    return {
        pathPart: match?.[1] || '',
        suffix: match?.[2] || '',
    };
}

function isExternalResource(reference) {
    if (path.isAbsolute(reference)) {
        return false;
    }
    return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference);
}

function resolveResourcePath(reference, document) {
    if (!reference) return undefined;
    const { pathPart } = splitResourceReference(reference);
    if (!pathPart) return undefined;

    if (pathPart.startsWith('file://')) {
        return vscode.Uri.parse(pathPart).fsPath;
    }

    if (path.isAbsolute(pathPart)) {
        return pathPart;
    }

    const workspaceRoot = getWorkspaceRootPath(document);
    if (/^[\\/]/.test(pathPart) && workspaceRoot) {
        return path.join(workspaceRoot, pathPart.replace(/^[\\/]+/, ''));
    }

    const docDir = path.dirname(document.fileName);
    const documentRelativePath = path.resolve(docDir, pathPart);
    if (fs.existsSync(documentRelativePath)) {
        return documentRelativePath;
    }

    if (workspaceRoot) {
        const workspaceRelativePath = path.resolve(workspaceRoot, pathPart);
        if (fs.existsSync(workspaceRelativePath)) {
            return workspaceRelativePath;
        }
    }

    return documentRelativePath;
}

function toWebviewResourceReference(reference, document, webview) {
    if (!reference) return reference;
    const { pathPart, suffix } = splitResourceReference(reference);
    if (!pathPart || isExternalResource(pathPart)) {
        return reference;
    }

    try {
        const resolvedPath = resolveResourcePath(pathPart, document);
        if (!resolvedPath || !fs.existsSync(resolvedPath)) {
            return reference;
        }
        return `${webview.asWebviewUri(vscode.Uri.file(resolvedPath)).toString()}${suffix}`;
    } catch (_) {
        return reference;
    }
}

function rewriteHtmlResourcePaths(html, document, webview) {
    return html.replace(
        /(<(?:img|source|video|audio)\b[^>]*?\s(?:src|poster)=["'])([^"']+)(["'])/gi,
        (match, prefix, resourcePath, suffix) => {
            const rewritten = toWebviewResourceReference(resourcePath, document, webview);
            return `${prefix}${rewritten}${suffix}`;
        }
    );
}

function resolveCustomStylePaths(document, styleEntries) {
    const resolvedPaths = [];
    for (const styleEntry of styleEntries || []) {
        try {
            const resolvedPath = resolveResourcePath(styleEntry, document);
            if (resolvedPath && fs.existsSync(resolvedPath)) {
                resolvedPaths.push(resolvedPath);
            }
        } catch (_) {
            // Ignore unreadable custom style entries.
        }
    }
    return resolvedPaths;
}

function getLocalResourceRoots(context, document, extraFilePaths = []) {
    const roots = new Map();
    const addRoot = (targetPath) => {
        if (!targetPath) return;
        const directory = fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
            ? targetPath
            : path.dirname(targetPath);
        roots.set(directory.toLowerCase(), vscode.Uri.file(directory));
    };

    addRoot(path.join(context.extensionPath, 'media'));
    addRoot(path.dirname(document.fileName));
    for (const folder of vscode.workspace.workspaceFolders || []) {
        addRoot(folder.uri.fsPath);
    }
    for (const extraFilePath of extraFilePaths) {
        addRoot(extraFilePath);
    }

    return Array.from(roots.values());
}

function getBlockSourceLines(md, markdownText) {
    return md.parse(markdownText, {}).flatMap(token => {
        if (token.level !== 0 || !token.map) {
            return [];
        }
        if (token.type.endsWith('_open')) {
            return [token.map[0]];
        }
        if (['fence', 'code_block', 'html_block', 'hr'].includes(token.type)) {
            return [token.map[0]];
        }
        return [];
    });
}

function createMarkdownItCheckboxFallback(md) {
    const arrayReplaceAt = md.utils.arrayReplaceAt;
    const pattern = /\[(X|\s|_|\-)\]\s(.*)/i;
    let lastId = 0;

    const createTokens = (Token, checked, label) => {
        const id = `checkbox${lastId++}`;
        const inputToken = new Token('checkbox_input', 'input', 0);
        inputToken.attrs = [['type', 'checkbox'], ['id', id]];
        if (checked) {
            inputToken.attrs.push(['checked', 'true']);
        }

        const labelOpenToken = new Token('label_open', 'label', 1);
        labelOpenToken.attrs = [['for', id]];

        const textToken = new Token('text', '', 0);
        textToken.content = label;

        return [
            inputToken,
            labelOpenToken,
            textToken,
            new Token('label_close', 'label', -1),
        ];
    };

    md.core.ruler.push('checkbox', state => {
        for (const blockToken of state.tokens) {
            if (blockToken.type !== 'inline' || !blockToken.children) {
                continue;
            }

            let tokens = blockToken.children;
            for (let i = tokens.length - 1; i >= 0; i--) {
                const token = tokens[i];
                if (token.type !== 'text') {
                    continue;
                }

                const matches = token.content.match(pattern);
                if (!matches) {
                    continue;
                }

                const checked = /^[xX]$/.test(matches[1]);
                tokens = arrayReplaceAt(tokens, i, createTokens(state.Token, checked, matches[2]));
                blockToken.children = tokens;
            }
        }
    });
}

function getActiveOrTrackedMarkdownEditor() {
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor?.document.languageId === 'markdown') {
        trackedDocument = activeEditor.document;
        trackedSelection = activeEditor.selection;
        return activeEditor;
    }

    const trackedEditor = vscode.window.visibleTextEditors.find(editor =>
        trackedDocument &&
        editor.document === trackedDocument &&
        editor.document.languageId === 'markdown'
    );

    if (trackedEditor) {
        trackedSelection = trackedEditor.selection;
    }

    return trackedEditor;
}

function getTrackedMarkdownDocument() {
    const editor = getActiveOrTrackedMarkdownEditor();
    if (editor) {
        return editor.document;
    }

    if (trackedDocument?.languageId === 'markdown') {
        return trackedDocument;
    }

    return undefined;
}

function getTrackedCursorLine() {
    const editor = getActiveOrTrackedMarkdownEditor();
    if (editor) {
        return editor.selection.active.line;
    }

    return trackedSelection?.active.line ?? 0;
}

function findNearestPageBreakLine(lines, cursorLine) {
    let nearestLine = -1;
    let nearestDist = Infinity;

    for (let i = 0; i < lines.length; i++) {
        if (!isPageBreakLine(lines[i])) {
            continue;
        }

        const dist = Math.abs(i - cursorLine);
        if (dist < nearestDist) {
            nearestDist = dist;
            nearestLine = i;
        }
    }

    return nearestLine;
}

function getPageBreakDeleteRange(lines, targetLine) {
    let startLine = targetLine;
    let endLine = targetLine;

    if (startLine > 0 && lines[startLine - 1].trim() === '') {
        startLine--;
    }
    if (endLine < lines.length - 1 && lines[endLine + 1].trim() === '') {
        endLine++;
    }

    return new vscode.Range(
        new vscode.Position(startLine, 0),
        new vscode.Position(endLine + 1, 0)
    );
}

async function insertPageBreakAtLine(document, line) {
    const edit = new vscode.WorkspaceEdit();
    const insertLine = Math.max(0, Math.min(line, document.lineCount));
    edit.insert(document.uri, new vscode.Position(insertLine, 0), createPageBreakSnippet(insertLine));
    return vscode.workspace.applyEdit(edit);
}

async function removePageBreakAtLine(document, targetLine) {
    const lines = document.getText().split('\n');
    if (targetLine < 0 || targetLine >= lines.length || !isPageBreakLine(lines[targetLine])) {
        return false;
    }

    const edit = new vscode.WorkspaceEdit();
    edit.delete(document.uri, getPageBreakDeleteRange(lines, targetLine));
    return vscode.workspace.applyEdit(edit);
}

async function removeAllPageBreaksFromDocument(document) {
    const text = document.getText();
    let newText = text.replace(PAGE_BREAK_REGEX, '\n');
    newText = newText.replace(PAGE_BREAK_CLASS_REGEX, '\n');
    newText = newText.replace(/\n{3,}/g, '\n\n');

    const fullRange = new vscode.Range(
        document.positionAt(0),
        document.positionAt(text.length)
    );

    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, fullRange, newText);
    return {
        applied: await vscode.workspace.applyEdit(edit),
        count: (text.match(PAGE_BREAK_REGEX) || []).length +
            (text.match(PAGE_BREAK_CLASS_REGEX) || []).length,
    };
}

function activate(context) {
    context.subscriptions.push(
        vscode.window.onDidChangeTextEditorSelection(e => {
            if (e.textEditor.document.languageId !== 'markdown') {
                return;
            }

            trackedDocument = e.textEditor.document;
            trackedSelection = e.selections[0] || e.textEditor.selection;
        })
    );

    // Open A4 Preview
    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.open', (uri) => {
            if (uri && uri.fsPath) {
                // Called from explorer context menu
                vscode.workspace.openTextDocument(uri).then(doc => {
                    vscode.window.showTextDocument(doc, vscode.ViewColumn.One).then(editor => {
                        openPreview(context, editor);
                    });
                });
            } else {
                const editor = vscode.window.activeTextEditor;
                if (!editor || editor.document.languageId !== 'markdown') {
                    vscode.window.showWarningMessage('Markdownファイルを開いてください');
                    return;
                }
                openPreview(context, editor);
            }
        })
    );

    // Insert page break at cursor
    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.insertPageBreak', async () => {
            const document = getTrackedMarkdownDocument();
            if (!document) return;

            const insertLine = Math.min(getTrackedCursorLine() + 1, document.lineCount);
            await insertPageBreakAtLine(document, insertLine);
        })
    );

    // Remove nearest page break
    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.removePageBreak', async () => {
            const document = getTrackedMarkdownDocument();
            if (!document) return;

            const lines = document.getText().split('\n');
            const nearestLine = findNearestPageBreakLine(lines, getTrackedCursorLine());
            if (nearestLine === -1) {
                vscode.window.showInformationMessage('改ページが見つかりません');
                return;
            }

            await removePageBreakAtLine(document, nearestLine);
        })
    );

    // Remove all page breaks
    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.removeAllPageBreaks', async () => {
            const document = getTrackedMarkdownDocument();
            if (!document) return;

            const result = await removeAllPageBreaksFromDocument(document);
            if (result.applied) {
                vscode.window.showInformationMessage(`${result.count}件の改ページを削除しました`);
            }
        })
    );
}

function isPageBreakLine(line) {
    const trimmed = line.trim();
    return PAGE_BREAK_STYLE_LINE_REGEX.test(trimmed) ||
           PAGE_BREAK_CLASS_LINE_REGEX.test(trimmed);
}

function createPageBreakSnippet(lineNumber) {
    return lineNumber > 0 ? `\n${PAGE_BREAK_TAG}\n\n` : `${PAGE_BREAK_TAG}\n\n`;
}

function openPreview(context, editor) {
    const column = vscode.ViewColumn.Beside;
    trackedDocument = editor.document;
    trackedSelection = editor.selection;

    if (currentPanel) {
        currentPanel.reveal(column);
        updatePreview(currentPanel, editor.document, context);
        return;
    }

    currentPanel = vscode.window.createWebviewPanel(
        'markdownA4Preview',
        'A4 Preview',
        column,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: getLocalResourceRoots(context, editor.document)
        }
    );

    updatePreview(currentPanel, editor.document, context);

    // Debounced update for realtime sync
    let updateTimer;
    const debouncedUpdate = (doc) => {
        clearTimeout(updateTimer);
        updateTimer = setTimeout(() => {
            if (currentPanel) updatePreview(currentPanel, doc, context);
        }, 300);
    };

    const changeDisposable = vscode.workspace.onDidChangeTextDocument(e => {
        if (currentPanel && e.document === trackedDocument) {
            debouncedUpdate(e.document);
        }
    });

    const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(e => {
        if (currentPanel && e && e.document.languageId === 'markdown') {
            trackedDocument = e.document;
            trackedSelection = e.selection;
            updatePreview(currentPanel, e.document, context);
            currentPanel.title = `A4 Preview: ${path.basename(e.document.fileName)}`;
        }
    });

    const configChangeDisposable = vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('markdown-pdf') && currentPanel && trackedDocument) {
            updatePreview(currentPanel, trackedDocument, context);
        }
    });

    // Handle messages from webview
    currentPanel.webview.onDidReceiveMessage(
        message => handleWebviewMessage(message, context),
        undefined,
        context.subscriptions
    );

    currentPanel.onDidDispose(() => {
        currentPanel = undefined;
        trackedDocument = undefined;
        clearTimeout(updateTimer);
        changeDisposable.dispose();
        editorChangeDisposable.dispose();
        configChangeDisposable.dispose();
    }, null, context.subscriptions);

    currentPanel.title = `A4 Preview: ${path.basename(editor.document.fileName)}`;
}

function getMarkdownPdfConfig() {
    const config = vscode.workspace.getConfiguration('markdown-pdf');
    return {
        marginTop: config.get('margin.top', '1.5cm'),
        marginBottom: config.get('margin.bottom', '1cm'),
        marginLeft: config.get('margin.left', '1cm'),
        marginRight: config.get('margin.right', '1cm'),
        scale: config.get('scale', 1),
        format: config.get('format', 'A4'),
        orientation: config.get('orientation', 'portrait'),
        headerTemplate: config.get('headerTemplate', ''),
        footerTemplate: config.get('footerTemplate', ''),
        printBackground: config.get('printBackground', true),
        styles: config.get('styles', []),
        includeDefaultStyles: config.get('includeDefaultStyles', true),
        highlightStyle: config.get('highlightStyle', ''),
        breaks: config.get('breaks', false),
    };
}

async function handleWebviewMessage(message, context) {
    if (message.command === 'updateSetting') {
        const document = trackedDocument || vscode.window.activeTextEditor?.document;
        const config = vscode.workspace.getConfiguration('markdown-pdf', document?.uri);
        try {
            await config.update(
                message.key,
                message.value,
                getConfigUpdateTarget(message.key, document)
            );
        } catch (err) {
            vscode.window.showErrorMessage(`設定の保存に失敗: ${err.message}`);
        }
    } else if (message.command === 'insertPageBreak') {
        // Insert page break from webview
        const line = message.insertLine ?? message.afterLine;
        if (line === -1) {
            // From toolbar: use VSCode command (at cursor)
            vscode.commands.executeCommand('markdownA4Preview.insertPageBreak');
            return;
        }
        const document = getTrackedMarkdownDocument();
        if (!document) return;

        if (typeof line === 'number' && line >= 0) {
            await insertPageBreakAtLine(document, line);
        }
    } else if (message.command === 'removePageBreak') {
        const document = getTrackedMarkdownDocument();
        if (!document) return;

        const targetLine = message.line;
        if (targetLine === -1) {
            // From toolbar: use the VSCode command (nearest to cursor)
            vscode.commands.executeCommand('markdownA4Preview.removePageBreak');
            return;
        }

        const lines = document.getText().split('\n');

        if (typeof targetLine === 'number' && targetLine >= 0 && targetLine < lines.length) {
            await removePageBreakAtLine(document, targetLine);
        }
    } else if (message.command === 'removeAllPageBreaks') {
        vscode.commands.executeCommand('markdownA4Preview.removeAllPageBreaks');
    }
}

function updatePreview(panel, document, context) {
    const pdfConfig = getMarkdownPdfConfig();
    const markdownText = document.getText();
    const fileName = path.basename(document.fileName, '.md');

    const md = markdownIt({
        html: true,
        breaks: pdfConfig.breaks,
        linkify: true,
        highlight: function (str, lang) {
            if (lang && hljs.getLanguage(lang)) {
                try {
                    return hljs.highlight(str, { language: lang }).value;
                } catch (_) { }
            }
            return '';
        }
    });
    // Match vscode-markdown-pdf task list rendering so preview stays close to exported PDF.
    md.use(markdownItCheckbox);

    const customStylePaths = resolveCustomStylePaths(document, pdfConfig.styles);
    panel.webview.options = {
        enableScripts: true,
        localResourceRoots: getLocalResourceRoots(context, document, customStylePaths),
    };

    const htmlBody = rewriteHtmlResourcePaths(md.render(markdownText), document, panel.webview);
    const blockSourceLines = getBlockSourceLines(md, markdownText);

    const mediaUri = panel.webview.asWebviewUri(
        vscode.Uri.file(path.join(context.extensionPath, 'media'))
    );

    const customStyleLinks = customStylePaths
        .map(stylePath => panel.webview.asWebviewUri(vscode.Uri.file(stylePath)).toString());

    // Build source line map for page-break insertion
    const lines = markdownText.split('\n');
    const pageBreakLines = [];
    lines.forEach((line, i) => {
        if (isPageBreakLine(line)) {
            pageBreakLines.push(i);
        }
    });

    const today = new Date().toISOString().split('T')[0];
    const extensionVersion = context.extension.packageJSON.version || '0.0.0';

    panel.webview.html = getWebviewHtml({
        mediaUri,
        htmlBody,
        pdfConfig,
        fileName,
        today,
        customStyleLinks,
        pageBreakLines,
        blockSourceLines,
        totalSourceLines: lines.length,
        extensionVersion,
    });
}

function getWebviewHtml({
    mediaUri,
    htmlBody,
    pdfConfig,
    fileName,
    today,
    customStyleLinks,
    pageBreakLines,
    blockSourceLines,
    totalSourceLines,
    extensionVersion
}) {
    const configJson = JSON.stringify(pdfConfig);

    return /*html*/`<!DOCTYPE html>
<html lang="ja">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="stylesheet" href="${mediaUri}/markdown.css">
    <link rel="stylesheet" href="${mediaUri}/markdown-pdf.css">
    <link rel="stylesheet" href="${mediaUri}/tomorrow.css">
    ${customStyleLinks.map(styleUri => `<link rel="stylesheet" href="${styleUri}">`).join('\n    ')}
    <style>
        :root {
            --scale: ${pdfConfig.scale};
            --margin-top: ${pdfConfig.marginTop};
            --margin-bottom: ${pdfConfig.marginBottom};
            --margin-left: ${pdfConfig.marginLeft};
            --margin-right: ${pdfConfig.marginRight};
        }
        * { box-sizing: border-box; }
        html, body {
            margin: 0 !important; padding: 0 !important;
            background: #e0e0e0;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", "Meiryo", sans-serif;
        }

        /* ===== Toolbar ===== */
        #toolbar {
            position: fixed; top: 0; left: 0; right: 0; z-index: 1001;
            background: #2d2d2d; color: #fff;
            display: flex; align-items: center; gap: 8px;
            padding: 4px 12px; font-size: 12px;
            box-shadow: 0 2px 6px rgba(0,0,0,0.3);
        }
        #toolbar button {
            background: #007acc; color: white; border: none;
            border-radius: 3px; padding: 4px 10px; cursor: pointer;
            font-size: 11px; white-space: nowrap;
        }
        #toolbar button:hover { background: #005a9e; }
        #toolbar button.danger { background: #c44; }
        #toolbar button.danger:hover { background: #a33; }
        #toolbar .separator { width: 1px; height: 20px; background: #555; }
        #toolbar .page-info { color: #aaa; margin-left: auto; }

        /* ===== Settings Panel ===== */
        #settings-panel {
            position: fixed; top: 34px; right: 10px; z-index: 1000;
            background: #fff; border: 1px solid #ccc; border-radius: 6px;
            padding: 14px; width: 300px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.15);
            display: none; font-size: 12px;
            max-height: calc(100vh - 50px); overflow-y: auto;
        }
        #settings-panel.visible { display: block; }
        #settings-panel h3 { margin: 0 0 10px 0; font-size: 13px; border-bottom: 1px solid #eee; padding-bottom: 6px; }
        .sg { margin-bottom: 10px; }
        .sg label { display: block; font-weight: bold; margin-bottom: 3px; color: #333; font-size: 11px; }
        .sr { display: flex; gap: 6px; align-items: center; margin-bottom: 4px; }
        .sr span { min-width: 20px; font-size: 11px; color: #666; }
        .sr input[type="text"] { width: 65px; padding: 2px 5px; border: 1px solid #ccc; border-radius: 3px; font-size: 11px; }
        .sr input[type="range"] { flex: 1; }
        .sr .vd { min-width: 36px; text-align: right; font-size: 11px; color: #007acc; }

        /* ===== Page container ===== */
        #page-container {
            display: flex; flex-direction: column; align-items: center;
            padding: 44px 20px 20px; gap: 0;
            transform-origin: top center;
        }

        /* ===== Page gap (clickable to insert page break) ===== */
        .page-gap {
            width: 100%; max-width: 800px;
            height: 24px;
            display: flex; align-items: center; justify-content: center;
            cursor: copy; position: relative;
        }
        .page-gap:hover { background: rgba(0,122,204,0.12); }
        .page-gap:hover::after {
            content: '+ 改ページ挿入';
            font-size: 10px; color: #007acc;
            background: white; padding: 2px 10px; border-radius: 999px;
            border: 2px dashed #007acc;
            box-shadow: 0 0 0 2px rgba(0,122,204,0.08);
        }

        /* ===== A4 page ===== */
        .a4-page {
            background: white;
            box-shadow: 0 2px 8px rgba(0,0,0,0.2);
            position: relative; overflow: visible;
        }
        .page-header {
            display: flex; justify-content: space-between; align-items: center;
            font-size: 9px; color: #888; position: absolute;
            top: 0; padding: 0 4px;
        }
        .page-footer {
            display: flex; justify-content: center; align-items: center;
            font-size: 9px; color: #888; position: absolute; bottom: 0;
        }
        .page-content {
            position: absolute; overflow: hidden; padding: 0 12px; color: #333;
            cursor: text; user-select: text;
        }
        .page-content * { cursor: text !important; }
        .page-content .md-block[data-source-line] { position: relative; }
        .page-content h1, .page-content h2, .page-content h3,
        .page-content h4, .page-content h5, .page-content h6 { color: #000; }
        .page-content a { color: #4271ae; }
        .page-content table { color: #333; }
        .page-content blockquote { color: #555; }
        .page-content hr { border-color: rgba(0,0,0,0.18); }
        .margin-guide {
            position: absolute;
            border: 1px dashed rgba(0, 120, 215, 0.15);
            pointer-events: none;
        }

        /* ===== Page-break indicator on page ===== */
        .pb-indicator {
            position: absolute; bottom: 2px; right: 8px;
            font-size: 9px; color: #c44; cursor: pointer;
            background: rgba(255,255,255,0.9); padding: 1px 6px;
            border-radius: 3px; border: 1px solid #c44;
        }
        .pb-indicator:hover { background: #fee; }

        /* Fixed insert button - never moves */
        #fixed-insert-btn {
            position: fixed;
            left: 8px; /* overridden by JS to align with page edge */
            top: 50%;
            transform: translateY(-50%);
            transition: left 0.15s ease;
            padding: 10px 6px;
            border: 1px solid #007acc;
            border-radius: 18px;
            background: #fff;
            color: #007acc;
            font-size: 11px;
            font-weight: 600;
            cursor: pointer;
            writing-mode: vertical-rl;
            text-orientation: mixed;
            letter-spacing: 0.08em;
            box-shadow: 0 4px 10px rgba(0,0,0,0.12);
            z-index: 1002;
        }
        #fixed-insert-btn:hover {
            background: #007acc;
            color: #fff;
        }

        #measure-area {
            position: absolute; left: -99999px; top: 0; visibility: hidden;
            padding: 0 12px; box-sizing: border-box;
        }
    </style>
</head>
<body>
    <div id="toolbar">
        <button id="btn-insert-pb" title="マウス位置のテキストに対応する位置へ改ページ挿入。未指定時はエディタカーソル位置を使用">📄 改ページ挿入</button>
        <button id="btn-remove-nearest" title="最寄りの改ページ削除">🗑 最寄り削除</button>
        <button id="btn-remove-all" class="danger" title="全改ページ削除">✕ 全削除</button>
        <div class="separator"></div>
        <button id="btn-settings">⚙ 設定</button>
        <span class="page-info" id="page-info"></span>
        <span style="color:#666;font-size:10px;margin-left:8px;" title="Markdown A4 Preview">v${extensionVersion}</span>
    </div>

    <button id="fixed-insert-btn" title="改ページ挿入（エディタカーソル位置）">改ページ挿入</button>

    <div id="settings-panel">
        <h3>Markdown PDF 設定</h3>
        <div class="sg">
            <label>マージン</label>
            <div class="sr"><span>上:</span><input type="text" id="set-mt" value="${pdfConfig.marginTop}" data-key="margin.top"></div>
            <div class="sr"><span>下:</span><input type="text" id="set-mb" value="${pdfConfig.marginBottom}" data-key="margin.bottom"></div>
            <div class="sr"><span>左:</span><input type="text" id="set-ml" value="${pdfConfig.marginLeft}" data-key="margin.left"></div>
            <div class="sr"><span>右:</span><input type="text" id="set-mr" value="${pdfConfig.marginRight}" data-key="margin.right"></div>
        </div>
        <div class="sg">
            <label>スケール</label>
            <div class="sr">
                <input type="range" id="set-scale" min="0.5" max="1.5" step="0.05" value="${pdfConfig.scale}">
                <span class="vd" id="scale-val">${pdfConfig.scale}</span>
            </div>
        </div>
        <div class="sg">
            <label>行間 (line-height)</label>
            <div class="sr">
                <input type="range" id="set-lh" min="1.0" max="2.5" step="0.1" value="1.6">
                <span class="vd" id="lh-val">1.6</span>
            </div>
        </div>
        <div class="sg">
            <label>フォントサイズ</label>
            <div class="sr">
                <input type="range" id="set-fs" min="8" max="24" step="1" value="14">
                <span class="vd" id="fs-val">14px</span>
            </div>
        </div>
    </div>

    <div id="page-container"></div>
    <div id="measure-area"></div>

    <script>
        const vscode = acquireVsCodeApi();
        const pdfConfig = ${configJson};
        const htmlBody = ${JSON.stringify(htmlBody)};
        const fileName = ${JSON.stringify(fileName)};
        const today = ${JSON.stringify(today)};
        const pageBreakLines = ${JSON.stringify(pageBreakLines)};
        const blockSourceLines = ${JSON.stringify(blockSourceLines)};
        const totalSourceLines = ${JSON.stringify(totalSourceLines)};

        const PX_PER_MM = 96 / 25.4;
        const savedState = vscode.getState() || {};
        const previewState = {
            lineHeight: typeof savedState.lineHeight === 'number' ? savedState.lineHeight : 1.6,
            fontSize: typeof savedState.fontSize === 'number' ? savedState.fontSize : 14,
            uiZoom: typeof savedState.uiZoom === 'number' ? savedState.uiZoom : 1
        };
        const interactionState = {
            insertLine: -1,
            totalPages: 0
        };

        function cssUnitToPx(v) {
            if (typeof v === 'number') return v;
            const s = String(v).trim(), n = parseFloat(s);
            if (s.endsWith('cm')) return n * 10 * PX_PER_MM;
            if (s.endsWith('mm')) return n * PX_PER_MM;
            if (s.endsWith('in')) return n * 96;
            return n;
        }

        const scale = pdfConfig.scale || 1;
        // Page size is fixed A4 (scale does NOT affect page dimensions)
        // Scale only affects content rendering (smaller scale = more content per page)
        const pageWidthPx = 210 * PX_PER_MM;
        const pageHeightPx = 297 * PX_PER_MM;
        const mTop = cssUnitToPx(pdfConfig.marginTop);
        const mBot = cssUnitToPx(pdfConfig.marginBottom);
        const mLeft = cssUnitToPx(pdfConfig.marginLeft);
        const mRight = cssUnitToPx(pdfConfig.marginRight);
        const cWidth = pageWidthPx - mLeft - mRight;
        const cHeight = pageHeightPx - mTop - mBot;

        function getLineHeightPx() {
            return previewState.fontSize * previewState.lineHeight;
        }

        function persistPreviewState() {
            vscode.setState(previewState);
        }

        function clamp(value, min, max) {
            return Math.max(min, Math.min(max, value));
        }

        function formatInsertLabel(insertLine) {
            if (insertLine < 0) {
                return '';
            }
            if (insertLine >= totalSourceLines) {
                return '末尾に改ページ';
            }
            return 'L' + (insertLine + 1) + ' の前で改ページ';
        }

        function updatePageInfo(total) {
            interactionState.totalPages = total;
            const parts = [total + ' ページ', '表示 ' + Math.round(previewState.uiZoom * 100) + '%'];
            document.getElementById('page-info').textContent = parts.join(' | ');
        }

        function applyPreviewZoom() {
            const container = document.getElementById('page-container');
            container.style.zoom = previewState.uiZoom;
            updatePageInfo(interactionState.totalPages || 0);
            positionFixedInsertBtn();
        }

        function positionFixedInsertBtn() {
            const btn = document.getElementById('fixed-insert-btn');
            if (!btn) return;
            const firstPage = document.querySelector('.a4-page');
            if (!firstPage) return;
            const pageRect = firstPage.getBoundingClientRect();
            // Place button just to the left of the A4 page
            const btnWidth = btn.offsetWidth || 30;
            btn.style.left = Math.max(2, pageRect.left - btnWidth - 6) + 'px';
        }

        // Reposition on scroll and resize
        window.addEventListener('scroll', positionFixedInsertBtn);
        window.addEventListener('resize', positionFixedInsertBtn);

        function hideInsertControls(exceptAction) {
            // No-op: per-page insert buttons removed; fixed button handles everything
        }

        function toLayoutPixels(renderedPixels) {
            return renderedPixels / previewState.uiZoom;
        }

        function getDisplayTopFromRange(range, pageRect, fallbackTop) {
            if (!range || typeof range.getBoundingClientRect !== 'function') {
                return fallbackTop;
            }
            const rect = range.getBoundingClientRect();
            if (!rect || (!rect.width && !rect.height)) {
                return fallbackTop;
            }
            return toLayoutPixels((rect.top - pageRect.top) + ((rect.height || 16) / 2));
        }

        function getBlockFromNode(node, pageContent) {
            if (!node) {
                return null;
            }
            const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
            if (!element) {
                return null;
            }
            const block = element.closest('.md-block[data-source-line]');
            return block && pageContent.contains(block) ? block : null;
        }

        function getCaretRangeFromPoint(clientX, clientY) {
            if (typeof document.caretRangeFromPoint === 'function') {
                return document.caretRangeFromPoint(clientX, clientY);
            }
            if (typeof document.caretPositionFromPoint === 'function') {
                const position = document.caretPositionFromPoint(clientX, clientY);
                if (!position) {
                    return null;
                }
                const range = document.createRange();
                range.setStart(position.offsetNode, position.offset);
                range.collapse(true);
                return range;
            }
            return null;
        }

        function resolveBoundaryTarget(pageEl, pageContent, clientX, clientY, insertAfterLine) {
            const blocks = Array.from(pageContent.querySelectorAll(':scope > .md-block[data-source-line]'));
            const pageRect = pageEl.getBoundingClientRect();
            if (!blocks.length) {
                return {
                    line: insertAfterLine,
                    top: mTop,
                };
            }

            const boundaries = [];
            blocks.forEach((block, index) => {
                const rect = block.getBoundingClientRect();
                boundaries.push({
                    line: Number(block.dataset.sourceLine || -1),
                    top: toLayoutPixels(rect.top - pageRect.top),
                    label: formatInsertLabel(Number(block.dataset.sourceLine || -1))
                });
                if (index === blocks.length - 1) {
                    boundaries.push({
                        line: insertAfterLine,
                        top: toLayoutPixels(rect.bottom - pageRect.top),
                        label: formatInsertLabel(insertAfterLine)
                    });
                }
            });

            const best = boundaries.reduce((nearest, candidate) => {
                if (!nearest) {
                    return candidate;
                }
                const nearestDistance = Math.abs((nearest.top * previewState.uiZoom + pageRect.top) - clientY);
                const candidateDistance = Math.abs((candidate.top * previewState.uiZoom + pageRect.top) - clientY);
                return candidateDistance < nearestDistance ? candidate : nearest;
            }, null) || { line: insertAfterLine, top: mTop };

            return best;
        }

        function setInsertTarget(action, target) {
            if (!target) {
                return;
            }
            interactionState.insertLine = target.line;
        }

        function resolveInsertTarget(pageEl, pageContent, clientX, clientY, insertAfterLine) {
            const range = getCaretRangeFromPoint(clientX, clientY);
            const blockFromCaret = getBlockFromNode(range?.startContainer, pageContent);
            const blockFromElement = getBlockFromNode(document.elementFromPoint(clientX, clientY), pageContent);
            const block = blockFromCaret || blockFromElement;
            if (block) {
                const pageRect = pageEl.getBoundingClientRect();
                const blockRect = block.getBoundingClientRect();
                const line = Number(block.dataset.sourceLine || -1);
                return {
                    line,
                    top: getDisplayTopFromRange(range, pageRect, toLayoutPixels(blockRect.top - pageRect.top))
                };
            }
            return resolveBoundaryTarget(pageEl, pageContent, clientX, clientY, insertAfterLine);
        }

        function updateInsertTargetFromSelection(pageEl, pageContent, action, insertAfterLine) {
            const selection = window.getSelection();
            if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
                return;
            }
            const range = selection.getRangeAt(0);
            if (!pageContent.contains(range.commonAncestorContainer)) {
                return;
            }
            const selectedBlock = getBlockFromNode(range.startContainer, pageContent);
            if (selectedBlock) {
                const pageRect = pageEl.getBoundingClientRect();
                const blockRect = selectedBlock.getBoundingClientRect();
                const line = Number(selectedBlock.dataset.sourceLine || -1);
                setInsertTarget(action, {
                    line,
                    top: getDisplayTopFromRange(range, pageRect, toLayoutPixels(blockRect.top - pageRect.top))
                });
                return;
            }
            const rects = range.getClientRects();
            const rect = rects.length ? rects[0] : range.getBoundingClientRect();
            if (!rect || (!rect.width && !rect.height)) {
                return;
            }
            setInsertTarget(action, resolveInsertTarget(pageEl, pageContent, rect.left, rect.top + (rect.height / 2), insertAfterLine));
        }

        // Track which page-break-line index corresponds to each page boundary
        let pageBoundaryBreakLines = [];

        // Content height available per page in layout (zoom-free) pixels.
        // All measurements in expandMeasuredBlocks/paginate use this unit.
        const cHeightLayout = cHeight / scale;

        function renderPages() {
            const m = document.getElementById('measure-area');
            // Measure WITHOUT zoom so getBoundingClientRect returns layout px.
            // Width = cWidth/scale = the CSS px width that content will occupy
            // (page-content also uses this width, then zoom scales it to cWidth).
            m.style.width = (cWidth / scale) + 'px';
            m.style.fontSize = previewState.fontSize + 'px';
            m.style.lineHeight = getLineHeightPx() + 'px';
            m.style.zoom = '1';   // measure in layout px, not viewport px
            m.style.transform = 'none';
            m.innerHTML = htmlBody;

            const imgs = m.querySelectorAll('img');
            Promise.all(Array.from(imgs).map(img =>
                img.complete ? Promise.resolve() :
                new Promise(r => { img.onload = r; img.onerror = r; })
            )).then(() => paginate(m));
        }

        function createMeasuredTable(tableEl, rows, includeCaption) {
            const table = tableEl.cloneNode(false);
            const children = Array.from(tableEl.children || []);

            for (const child of children) {
                const tag = child.tagName;
                if (tag === 'CAPTION') {
                    if (includeCaption) {
                        table.appendChild(child.cloneNode(true));
                    }
                    continue;
                }
                if (tag === 'COLGROUP' || tag === 'THEAD') {
                    table.appendChild(child.cloneNode(true));
                }
            }

            const tbody = document.createElement('tbody');
            for (const row of rows) {
                tbody.appendChild(row.cloneNode(true));
            }
            table.appendChild(tbody);
            return table;
        }

        function getMeasureScratch(measureRoot) {
            let scratch = measureRoot.querySelector(':scope > .measure-scratch');
            if (!scratch) {
                scratch = document.createElement('div');
                scratch.className = 'measure-scratch';
                scratch.style.cssText = [
                    'position:absolute',
                    'left:0',
                    'top:0',
                    'width:100%',
                    'visibility:hidden',
                    'pointer-events:none'
                ].join(';');
                measureRoot.appendChild(scratch);
            }
            return scratch;
        }

        function measureFragmentHeight(measureRoot, element) {
            const scratch = getMeasureScratch(measureRoot);
            scratch.replaceChildren(element);
            const height = element.getBoundingClientRect().height;
            scratch.replaceChildren();
            return height;
        }

        function splitTableIntoFragments(tableEl, sourceLine, measureRoot) {
            const rows = Array.from(tableEl.tBodies || []).flatMap(section => Array.from(section.rows || []));
            if (!rows.length) {
                return [{
                    height: tableEl.getBoundingClientRect().height,
                    html: tableEl.outerHTML,
                    isPB: false,
                    breakLineNum: -1,
                    sourceLine
                }];
            }

            const fragments = [];
            let currentRows = [];
            let lastMeasuredHeight = 0;

            const finalizeFragment = (includeCaption) => {
                if (!currentRows.length) {
                    return;
                }
                const fragmentTable = createMeasuredTable(tableEl, currentRows, includeCaption);
                const height = measureFragmentHeight(measureRoot, fragmentTable);
                fragments.push({
                    height,
                    html: fragmentTable.outerHTML,
                    isPB: false,
                    breakLineNum: -1,
                    sourceLine
                });
                currentRows = [];
                lastMeasuredHeight = 0;
            };

            rows.forEach((row, index) => {
                const nextRows = currentRows.concat(row);
                const candidateTable = createMeasuredTable(tableEl, nextRows, fragments.length === 0);
                const candidateHeight = measureFragmentHeight(measureRoot, candidateTable);

                if (currentRows.length > 0 && candidateHeight > cHeightLayout) {
                    finalizeFragment(fragments.length === 0);
                    currentRows.push(row);
                    const singleRowTable = createMeasuredTable(tableEl, currentRows, fragments.length === 0);
                    lastMeasuredHeight = measureFragmentHeight(measureRoot, singleRowTable);
                } else {
                    currentRows = nextRows;
                    lastMeasuredHeight = candidateHeight;
                }

                if (index === rows.length - 1 && currentRows.length > 0) {
                    const finalTable = createMeasuredTable(tableEl, currentRows, fragments.length === 0);
                    fragments.push({
                        height: lastMeasuredHeight || measureFragmentHeight(measureRoot, finalTable),
                        html: finalTable.outerHTML,
                        isPB: false,
                        breakLineNum: -1,
                        sourceLine
                    });
                }
            });
            return fragments;
        }

        function expandMeasuredBlocks(measureRoot, rawBlocks) {
            const expanded = [];
            expanded._pbLineIdx = 0;
            const measureRect = measureRoot.getBoundingClientRect();
            let previousBottom = 0;
            rawBlocks.forEach((el, index) => {
                const isPB = el.classList.contains('page') ||
                    (el.style && el.style.pageBreakBefore === 'always') ||
                    (el.style && el.style.pageBreakAfter === 'always') ||
                    (el.tagName === 'DIV' && el.style.cssText.includes('page-break'));
                let breakLineNum = -1;
                if (isPB && expanded._pbLineIdx < pageBreakLines.length) {
                    breakLineNum = pageBreakLines[expanded._pbLineIdx++];
                }

                const sourceLine = blockSourceLines[index] ?? -1;
                const rect = el.getBoundingClientRect();
                const top = rect.top - measureRect.top;
                const bottom = rect.bottom - measureRect.top;
                const flowHeight = Math.max(rect.height, bottom - previousBottom);

                // Store both margins for margin-collapse compensation at page boundaries
                const cs = window.getComputedStyle(el);
                const computedMarginTop = parseFloat(cs.marginTop) || 0;
                const computedMarginBottom = parseFloat(cs.marginBottom) || 0;

                if (!isPB && el.tagName === 'TABLE') {
                    const fragments = splitTableIntoFragments(el, sourceLine, measureRoot);
                    if (fragments.length > 0) {
                        fragments[0].height += Math.max(0, top - previousBottom);
                        fragments[0].marginTop = computedMarginTop;
                    }
                    // Other fragments have no extra margins; last fragment gets table's marginBottom
                    fragments.forEach((f, i) => {
                        if (i > 0 && f.marginTop === undefined) f.marginTop = 0;
                        if (f.marginBottom === undefined) f.marginBottom = 0;
                    });
                    if (fragments.length > 0) {
                        fragments[fragments.length - 1].marginBottom = computedMarginBottom;
                    }
                    expanded.push(...fragments);
                    previousBottom = bottom;
                    return;
                }

                expanded.push({
                    height: flowHeight,
                    html: el.outerHTML,
                    isPB,
                    breakLineNum,
                    sourceLine,
                    marginTop: computedMarginTop,
                    marginBottom: computedMarginBottom
                });
                previousBottom = bottom;
            });

            delete expanded._pbLineIdx;
            return expanded;
        }

        function paginate(m) {
            const container = document.getElementById('page-container');
            container.innerHTML = '';
            pageBoundaryBreakLines = [];
            interactionState.insertLine = -1;

            const blocks = Array.from(m.children);
            if (!blocks.length) {
                container.appendChild(createGap(0));
                container.appendChild(createPage(1, 1, '', [], -1, totalSourceLines));
                updatePageInfo(1);
                applyPreviewZoom();
                return;
            }

            const infos = expandMeasuredBlocks(m, blocks);

            const pages = [];
            let cur = [];
            let curH = 0;
            const getFirstSourceLine = (blocksOnPage) => {
                for (const block of blocksOnPage) {
                    if (typeof block.sourceLine === 'number' && block.sourceLine >= 0) {
                        return block.sourceLine;
                    }
                }
                return -1;
            };

            // Track last block on current page for margin collapse compensation
            let prevBlock = null;

            for (const b of infos) {
                const hasPBBefore = b.html.includes('page-break-before: always') ||
                    b.html.includes('page-break-before:always');

                if (hasPBBefore && cur.length > 0) {
                    pages.push({ blocks: cur, breakLineNum: b.breakLineNum, firstLine: getFirstSourceLine(cur) });
                    prevBlock = cur[cur.length - 1] || null;
                    cur = []; curH = 0;
                }

                // Margin collapse compensation at page boundary:
                // In continuous flow, prev.marginBottom and b.marginTop collapse into
                // max(prev.marginBottom, b.marginTop). When split across pages, both
                // margins render independently. The extra space is approximately
                // min(prev.marginBottom, b.marginTop) — the margin that was "free"
                // during continuous measurement but must now be accounted for.
                let boundaryCost = 0;
                if (cur.length === 0 && prevBlock && pages.length > 0) {
                    const pMB = prevBlock.marginBottom || 0;
                    const bMT = b.marginTop || 0;
                    boundaryCost = Math.min(pMB, bMT);
                }

                if (curH + b.height + boundaryCost > cHeightLayout && cur.length > 0) {
                    pages.push({ blocks: cur, breakLineNum: -1, firstLine: getFirstSourceLine(cur) });
                    prevBlock = cur[cur.length - 1] || null;
                    cur = []; curH = 0;
                    // Recalculate boundaryCost for the fresh page
                    if (prevBlock) {
                        const pMB = prevBlock.marginBottom || 0;
                        const bMT = b.marginTop || 0;
                        boundaryCost = Math.min(pMB, bMT);
                    }
                }

                if (b.isPB) {
                    if (cur.length > 0) {
                        pages.push({ blocks: cur, breakLineNum: b.breakLineNum, firstLine: getFirstSourceLine(cur) });
                        prevBlock = cur[cur.length - 1] || null;
                    }
                    cur = []; curH = 0;
                    continue;
                }

                cur.push(b);
                curH += b.height + boundaryCost;
            }
            if (cur.length > 0) pages.push({ blocks: cur, breakLineNum: -1, firstLine: getFirstSourceLine(cur) });
            if (!pages.length) pages.push({ blocks: [], breakLineNum: -1, firstLine: 0 });

            const total = pages.length;
            container.appendChild(createGap(Math.max(0, pages[0].firstLine)));
            pages.forEach((pg, i) => {
                const html = pg.blocks.map(b => b.html).join('\\n');
                const insertAfterLine = i + 1 < pages.length
                    ? Math.max(0, pages[i + 1].firstLine)
                    : totalSourceLines;
                container.appendChild(createPage(i + 1, total, html, pg.blocks, pg.breakLineNum, insertAfterLine));
                pageBoundaryBreakLines.push(pg.breakLineNum);
                container.appendChild(createGap(insertAfterLine));
            });

            updatePageInfo(total);
            applyPreviewZoom();
        }

        function createGap(insertLine) {
            const gap = document.createElement('div');
            gap.className = 'page-gap';
            gap.style.maxWidth = pageWidthPx + 'px';
            gap.addEventListener('click', () => {
                vscode.postMessage({ command: 'insertPageBreak', insertLine: insertLine });
            });
            return gap;
        }

        function createPage(num, total, html, blocks, breakLineNum, insertAfterLine) {
            const pg = document.createElement('div');
            pg.className = 'a4-page';
            pg.style.width = pageWidthPx + 'px';
            pg.style.height = pageHeightPx + 'px';

            // Margin guide
            const g = document.createElement('div');
            g.className = 'margin-guide';
            g.style.cssText = 'top:'+mTop+'px;left:'+mLeft+'px;width:'+cWidth+'px;height:'+cHeight+'px;';
            pg.appendChild(g);

            // Header
            const hdr = document.createElement('div');
            hdr.className = 'page-header';
            hdr.style.cssText = 'top:0;left:'+mLeft+'px;right:'+mRight+'px;height:'+mTop+'px;line-height:'+mTop+'px;';
            hdr.innerHTML = '<span>'+fileName+'</span><span>'+today+'</span>';
            pg.appendChild(hdr);

            // Content
            const c = document.createElement('div');
            c.className = 'page-content';
            c.style.cssText = 'top:'+mTop+'px;left:'+mLeft+'px;width:'+(cWidth/scale)+'px;height:'+(cHeight/scale)+'px;font-size:'+previewState.fontSize+'px;line-height:'+getLineHeightPx()+'px;zoom:'+scale+';overflow:hidden;';
            c.innerHTML = html;
            Array.from(c.children).forEach((child, index) => {
                const block = blocks[index];
                if (!block || typeof block.sourceLine !== 'number' || block.sourceLine < 0) {
                    return;
                }
                child.classList.add('md-block');
                child.dataset.sourceLine = String(block.sourceLine);
            });
            pg.appendChild(c);

            // Update interactionState.insertLine on mouse events (no visible per-page button)
            c.addEventListener('mousemove', event => {
                const target = resolveInsertTarget(pg, c, event.clientX, event.clientY, insertAfterLine);
                if (target && typeof target.line === 'number' && target.line >= 0) {
                    interactionState.insertLine = target.line;
                }
            });

            // Footer
            const ftr = document.createElement('div');
            ftr.className = 'page-footer';
            ftr.style.cssText = 'bottom:0;left:'+mLeft+'px;right:'+mRight+'px;height:'+mBot+'px;line-height:'+mBot+'px;';
            ftr.innerHTML = '<span>'+num+' / '+total+'</span>';
            pg.appendChild(ftr);

            // Page-break indicator (if this page ends with explicit break)
            if (breakLineNum >= 0) {
                const ind = document.createElement('div');
                ind.className = 'pb-indicator';
                ind.textContent = '✕ 改ページ (L' + (breakLineNum + 1) + ')';
                ind.title = 'クリックでこの改ページを削除';
                ind.addEventListener('click', () => {
                    vscode.postMessage({ command: 'removePageBreak', line: breakLineNum });
                });
                pg.appendChild(ind);
            }

            return pg;
        }

        // ===== Toolbar buttons =====
        document.getElementById('btn-insert-pb').addEventListener('click', () => {
            const insertLine = Number.isInteger(interactionState.insertLine) && interactionState.insertLine >= 0
                ? interactionState.insertLine
                : -1;
            vscode.postMessage({ command: 'insertPageBreak', insertLine });
        });
        document.getElementById('btn-remove-nearest').addEventListener('click', () => {
            vscode.postMessage({ command: 'removePageBreak', line: -1 });
        });
        document.getElementById('btn-remove-all').addEventListener('click', () => {
            // Handled by VSCode command
            vscode.postMessage({ command: 'removeAllPageBreaks' });
        });

        // ===== Fixed insert button (position: fixed, never moves) =====
        document.getElementById('fixed-insert-btn').addEventListener('click', () => {
            const insertLine = Number.isInteger(interactionState.insertLine) && interactionState.insertLine >= 0
                ? interactionState.insertLine
                : -1;
            vscode.postMessage({ command: 'insertPageBreak', insertLine });
        });

        // ===== Settings =====
        document.getElementById('btn-settings').addEventListener('click', () => {
            document.getElementById('settings-panel').classList.toggle('visible');
        });

        document.querySelectorAll('#settings-panel input[type="text"]').forEach(input => {
            input.addEventListener('change', () => {
                vscode.postMessage({ command: 'updateSetting', key: input.dataset.key, value: input.value });
            });
        });

        const scaleSlider = document.getElementById('set-scale');
        const scaleDisp = document.getElementById('scale-val');
        scaleSlider.addEventListener('input', () => { scaleDisp.textContent = scaleSlider.value; });
        scaleSlider.addEventListener('change', () => {
            vscode.postMessage({ command: 'updateSetting', key: 'scale', value: parseFloat(scaleSlider.value) });
        });

        const lhSlider = document.getElementById('set-lh');
        const lhDisp = document.getElementById('lh-val');
        lhSlider.addEventListener('input', () => {
            previewState.lineHeight = parseFloat(lhSlider.value);
            lhDisp.textContent = lhSlider.value;
            persistPreviewState();
            renderPages();
        });

        const fsSlider = document.getElementById('set-fs');
        const fsDisp = document.getElementById('fs-val');
        fsSlider.addEventListener('input', () => {
            previewState.fontSize = parseFloat(fsSlider.value);
            fsDisp.textContent = fsSlider.value + 'px';
            persistPreviewState();
            renderPages();
        });

        window.addEventListener('wheel', event => {
            if (!event.ctrlKey) {
                return;
            }
            event.preventDefault();
            const delta = event.deltaY < 0 ? 0.1 : -0.1;
            const nextZoom = clamp(Number((previewState.uiZoom + delta).toFixed(2)), 0.4, 2.5);
            if (nextZoom === previewState.uiZoom) {
                return;
            }
            previewState.uiZoom = nextZoom;
            persistPreviewState();
            applyPreviewZoom();
        }, { passive: false });

        lhSlider.value = String(previewState.lineHeight);
        lhDisp.textContent = String(previewState.lineHeight);
        fsSlider.value = String(previewState.fontSize);
        fsDisp.textContent = previewState.fontSize + 'px';

        renderPages();
    </script>
</body>
</html>`;
}

function deactivate() {
    if (currentPanel) currentPanel.dispose();
}

module.exports = { activate, deactivate };
