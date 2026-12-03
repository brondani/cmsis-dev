const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");
const releaseProbe = require("./release-probe");

exports.run = async () => {
    const sources = JSON.parse(fs.readFileSync(path.join(__dirname, "sources.json"), "utf8"));
    const output = path.join(__dirname, "editor-state.json");
    const report = () => {
        const editor = vscode.window.activeTextEditor;
        const document = editor?.document;
        const activeFile = document ? vscode.workspace.asRelativePath(document.uri, false) : null;
        const cursorLine = editor ? editor.selection.active.line + 1 : null;
        const textAt = (line) => document && line > 0 && line <= document.lineCount
            ? document.lineAt(line - 1).text.slice(0, 4000) : null;
        const visibleRanges = editor?.visibleRanges.map(({ start, end }) => ({ start: start.line + 1, end: end.line + 1 })) ?? [];
        const lines = Object.fromEntries(sources.flatMap(source => source.file === activeFile
            ? [[source.line, textAt(source.line)]] : []));
        fs.writeFileSync(output + ".tmp", JSON.stringify({ activeFile, cursorLine, cursorText: textAt(cursorLine), visibleRanges, lines }));
        fs.renameSync(output + ".tmp", output);
    };
    report();
    const timer = setInterval(report, 100);
    try {
        await releaseProbe.run();
    } finally {
        clearInterval(timer);
    }
};
