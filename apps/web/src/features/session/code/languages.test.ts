import { describe, expect, it } from 'vitest';
import {
  codeLanguage,
  fileLanguage,
  languageHints,
  loadGrammar,
  type CodeLanguage,
} from './languages';

/** A line in each language that its grammar must split into tokens. */
const SAMPLES: Record<CodeLanguage, string> = {
  bash: 'echo "$HOME" # home',
  batch: '@echo off\nset NAME=world',
  c: 'int main(void) { return 0; }',
  clojure: '(defn add [a b] (+ a b))',
  cmake: 'cmake_minimum_required(VERSION 3.20)',
  cpp: 'template <typename T> class Box { public: T value; };',
  csharp: 'public class Box { public int Value { get; set; } }',
  css: 'a { color: red; }',
  dart: 'void main() { print("hi"); }',
  diff: '+added\n-removed',
  docker: 'FROM node:24\nRUN echo hi',
  elixir: 'defmodule Box do\n  def run, do: :ok\nend',
  erlang: '-module(box).\nrun() -> ok.',
  fsharp: 'let add a b = a + b',
  go: 'func main() { fmt.Println("hi") }',
  graphql: 'query { user(id: 1) { name } }',
  groovy: 'def name = "world"',
  haskell: 'main :: IO ()\nmain = putStrLn "hi"',
  hcl: 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}',
  ini: '[section]\nkey = value',
  java: 'public class Box { void run() { return; } }',
  javascript: 'const x = 1; // one',
  json: '{"a": 1}',
  json5: '{a: 1, // one\n}',
  jsx: 'const a = <div className="x">hi</div>;',
  julia: 'function add(a, b)\n  return a + b\nend',
  kotlin: 'fun main() { val x = 1 }',
  latex: '\\section{Title} % comment',
  less: '@color: red;\na { color: @color; }',
  lua: 'local function greet(name)\n  return "hi " .. name -- greet\nend',
  makefile: 'all: build\n\t@echo done',
  markdown: '# Title\n\n*text*',
  markup: '<div class="x">hi</div>',
  nginx: 'server { listen 80; }',
  nix: '{ pkgs ? import <nixpkgs> {} }: pkgs.hello',
  objectivec: '@interface Box : NSObject\n@end',
  ocaml: 'let add a b = a + b',
  perl: 'my $name = "world";',
  php: '<?php echo "hi"; ?>',
  powershell: 'Write-Host "hi" # greet',
  protobuf: 'message Box { string name = 1; }',
  python: 'def run():\n    return 1  # one',
  r: 'x <- c(1, 2) # numbers',
  ruby: 'def run\n  puts "hi"\nend',
  rust: 'fn main() { let x = 1; }',
  sass: '$color: red\na\n  color: $color',
  scala: 'object Box { def run(): Unit = () }',
  scss: '$color: red;\na { color: $color; }',
  solidity: 'contract Box { uint256 value; }',
  sql: 'SELECT * FROM t WHERE id = 1;',
  swift: 'func run() -> Int { return 1 }',
  toml: '[package]\nname = "x"',
  tsx: 'const a = <Box value={1} />;',
  typescript: 'const x: number = 1;',
  vim: 'set number " show numbers',
  yaml: 'key: value # comment',
  zig: 'const std = @import("std");',
};

async function tokenCount(language: CodeLanguage): Promise<number> {
  const refractor = await loadGrammar(language);
  const root = refractor.highlight(SAMPLES[language], language);
  return root.children.filter((node) => node.type === 'element').length;
}

describe('code languages', () => {
  const { names, files } = languageHints();

  it.each(names)('the fence name or extension %s yields %s tokens', async (hint, language) => {
    expect(codeLanguage(hint)).toBe(language);
    expect(codeLanguage(`${hint.toUpperCase()} title="x"`)).toBe(language);
    expect(fileLanguage(`dir-name.${hint}`)).toBe(language);
    expect(await tokenCount(language)).toBeGreaterThan(0);
  });

  it.each(files)('the file name %s yields %s tokens', async (name, language) => {
    expect(fileLanguage(name)).toBe(language);
    expect(await tokenCount(language)).toBeGreaterThan(0);
  });

  it('maps the reported Lua file and fence', () => {
    expect(fileLanguage('init.lua')).toBe('lua');
    expect(codeLanguage('lua')).toBe('lua');
  });

  it('keeps Dockerfiles, env files and unknown names apart', () => {
    expect(fileLanguage('Dockerfile.dev')).toBe('docker');
    expect(fileLanguage('Containerfile')).toBe('docker');
    expect(fileLanguage('.env.local')).toBe('bash');
    expect(fileLanguage('notes.txt')).toBeNull();
    expect(fileLanguage('LICENSE')).toBeNull();
    expect(codeLanguage(undefined)).toBeNull();
    expect(codeLanguage('toString')).toBeNull();
  });
});
