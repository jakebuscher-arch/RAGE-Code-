import * as ts from 'typescript';
import * as fs from 'fs/promises';
import * as path from 'path';

export interface CodeMap {
    files: Record<string, FileSymbols>;
}

export interface FileSymbols {
    classes: string[];
    functions: string[];
    imports: string[];
    exports: string[];
}

export async function generateCodeMap(rootDir: string): Promise<CodeMap> {
    const map: CodeMap = { files: {} };
    
    // Simple recursive file walk and TS parsing
    async function visit(dir: string) {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (
                entry.isDirectory() &&
                !['node_modules', 'out', 'dist', 'build', '.git', 'backup', 'coverage'].some(d => entry.name.includes(d)) &&
                !entry.name.startsWith('.')
            ) {
                await visit(fullPath);
            } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) {
                const content = await fs.readFile(fullPath, 'utf-8');
                map.files[path.relative(rootDir, fullPath)] = parseFile(content);
            }
        }
    }

    await visit(rootDir);
    return map;
}

function parseFile(content: string): FileSymbols {
    const sourceFile = ts.createSourceFile('temp.ts', content, ts.ScriptTarget.Latest, true);
    const symbols: FileSymbols = { classes: [], functions: [], imports: [], exports: [] };

    function visitNode(node: ts.Node) {
        if (ts.isClassDeclaration(node) && node.name) {
            symbols.classes.push(node.name.text);
        } else if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
            symbols.functions.push(node.name?.getText() || 'anonymous');
        } else if (ts.isImportDeclaration(node)) {
            symbols.imports.push(node.moduleSpecifier.getText());
        } else if (ts.isExportDeclaration(node) || (ts.isVariableStatement(node) && hasExportModifier(node))) {
            symbols.exports.push(node.getText().substring(0, 200));
        }
        ts.forEachChild(node, visitNode);
    }

    function hasExportModifier(node: ts.Node): boolean {
        const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
        return !!modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    }

    visitNode(sourceFile);
    return symbols;
}
