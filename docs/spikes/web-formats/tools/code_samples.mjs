// code_samples.mjs - hand-written labelled corpus for the language detector (written by this spike, not from Linguist).
//   node tools/code_samples.mjs   ->  samples_code/<nn>/<filename>  +  samples_code/manifest.json
// Each entry: [filename, expected Linguist language name, source, expected symbol names | undefined]
// Heavy on ambiguous extensions (.h .m .pl .ts .v .sql .fs .pp .d .cls .t .r .cs .rs .inc) and extensionless files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const S = [];
const add = (name, lang, text, symbols) => S.push([name, lang, text.replace(/^\n/, ''), symbols]);

add('inventory.py', 'Python', `
import dataclasses

@dataclasses.dataclass
class StockItem:
    sku: str
    def is_low(self, threshold=5):
        return self.qty < threshold

async def fetch_prices(skus):
    return {s: 1.0 for s in skus}
`, ['StockItem', 'is_low', 'fetch_prices']);
add('cart.js', 'JavaScript', `
import { formatMoney } from './money.js';
export class ShoppingCart {
  addItem(item) { this.items.push(item); }
}
export function total(cart) { return cart.items.reduce((a, b) => a + b.price, 0); }
const applyTax = (amount, rate) => amount * (1 + rate);
`, ['ShoppingCart', 'addItem', 'total', 'applyTax']);
add('api.ts', 'TypeScript', `
export interface User { id: number; name: string }
export type Role = 'admin' | 'user';
export enum Status { Active, Disabled }
export async function loadUser(id: number): Promise<User> {
  return fetch('/u/' + id).then((r) => r.json());
}
export class UserStore {
  private users: User[] = [];
  find(id: number): User | undefined { return this.users.find((u) => u.id === id); }
}
`, ['User', 'Role', 'Status', 'loadUser', 'UserStore', 'find']);
add('translations.ts', 'XML', `
<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE TS>
<TS version="2.1" language="de_DE">
<context><name>MainWindow</name>
  <message><source>Open File</source><translation>Datei öffnen</translation></message>
</context>
</TS>
`);
add('Button.tsx', 'TSX', `
import React from 'react';
type Props = { label: string; onClick: () => void };
export function Button({ label, onClick }: Props) {
  return <button onClick={onClick}>{label}</button>;
}
`, ['Props', 'Button']);
add('Main.java', 'Java', `
package com.example.sift;
import java.util.List;
public class Main {
    private final List<String> names;
    public static void main(String[] args) { System.out.println("hi"); }
    protected int countNames() { return names.size(); }
}
interface Shape { double area(); }
`, ['Main', 'main', 'countNames', 'Shape']);
add('ring.c', 'C', `
#include <stdio.h>
#include "ring.h"
struct ring_buffer {
    int head;
};
static int ring_push(struct ring_buffer *rb, int v)
{
    return rb->head++;
}
int main(void) {
    printf("%d\\n", 1);
    return 0;
}
`, ['ring_buffer', 'ring_push', 'main']);
add('ring.h', 'C', `
#ifndef RING_H
#define RING_H
#include <stddef.h>
typedef struct ring_buffer ring_buffer_t;
int ring_init(ring_buffer_t *rb, size_t capacity);
#define RING_MAX(a, b) ((a) > (b) ? (a) : (b))
#endif
`);
add('matrix.h', 'C++', `
#pragma once
#include <vector>
namespace sift {
template <typename T>
class Matrix {
public:
    explicit Matrix(std::size_t n) : data_(n * n) {}
    T& at(std::size_t r, std::size_t c);
private:
    std::vector<T> data_;
};
}
`, ['sift', 'Matrix']);
add('AppDelegate.h', 'Objective-C', `
#import <Cocoa/Cocoa.h>
@class IndexController;
@interface AppDelegate : NSObject <NSApplicationDelegate>
@property (nonatomic, strong) IndexController *indexer;
- (void)startIndexing:(NSURL *)folder;
@end
`, ['AppDelegate', 'startIndexing']);
add('matrix.cpp', 'C++', `
#include <iostream>
#include "matrix.h"
namespace sift {
class Timer {
public:
    void start();
};
void Timer::start() {
    std::cout << "start" << std::endl;
}
}
int main(int argc, char** argv) {
    return 0;
}
`, ['sift', 'Timer', 'Timer::start', 'main']);
add('AppDelegate.m', 'Objective-C', `
#import "AppDelegate.h"
@implementation AppDelegate
- (void)startIndexing:(NSURL *)folder {
    NSLog(@"indexing %@", folder);
}
+ (instancetype)shared { return nil; }
@end
`, ['AppDelegate', 'startIndexing', 'shared']);
add('fit_curve.m', 'MATLAB', `
% Fit a polynomial to noisy data
function [coeffs, err] = fit_curve(x, y, order)
    coeffs = polyfit(x, y, order);
    err = norm(polyval(coeffs, x) - y);
end
`, ['fit_curve']);
add('report.pl', 'Perl', `
#!/usr/bin/perl
use strict;
use warnings;
package Report::Builder;
sub new { my ($class, %args) = @_; return bless {%args}, $class; }
sub render {
    my $self = shift;
    print "Total: $self->{total}\\n";
}
1;
`, ['Report::Builder', 'new', 'render']);
add('family.pl', 'Prolog', `
parent(tom, bob).
parent(bob, ann).
grandparent(X, Z) :- parent(X, Y), parent(Y, Z).
?- grandparent(tom, Who).
`);
add('counter.v', 'Verilog', `
\`timescale 1ns / 1ps
module counter #(parameter WIDTH = 8) (
    input wire clk,
    input wire rst,
    output reg [WIDTH-1:0] count
);
    always @(posedge clk) begin
        if (rst) count <= 0; else count <= count + 1;
    end
endmodule
`, ['counter']);
add('plus_comm.v', 'Rocq Prover', `
Require Import Arith.
Theorem plus_comm : forall n m : nat, n + m = m + n.
Proof.
  intros n m. induction n; simpl; auto.
Qed.
`);
add('hello.v', 'V', `
module main

fn add(a int, b int) int {
	return a + b
}

fn main() {
	println(add(2, 3))
}
`);
add('schema.sql', 'SQL', `
CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE
);
CREATE INDEX idx_customers_email ON customers (email);
SELECT id, email FROM customers WHERE email LIKE '%@example.com';
`, ['customers', 'idx_customers_email']);
add('audit.sql', 'PLpgSQL', `
CREATE OR REPLACE FUNCTION log_change() RETURNS trigger AS $$
BEGIN
  INSERT INTO audit_log(table_name, changed_at) VALUES (TG_TABLE_NAME, now());
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`, ['log_change']);
add('orders.sql', 'TSQL', `
DECLARE @cutoff DATETIME = GETDATE();
SELECT TOP 10 * FROM [dbo].[Orders] WHERE CreatedAt < @cutoff;
GO
CREATE PROCEDURE dbo.ArchiveOrders AS
BEGIN TRY
  DELETE FROM [dbo].[Orders] OUTPUT DELETED.* INTO [dbo].[OrdersArchive];
END TRY
BEGIN CATCH
END CATCH
GO
`, ['dbo.ArchiveOrders']);
add('Shapes.fs', 'F#', `
namespace Geometry
module Shapes =
    type Shape =
        | Circle of float
        | Rect of float * float
    let area shape =
        match shape with
        | Circle r -> System.Math.PI * r * r
        | Rect (w, h) -> w * h
`);
add('blur.fs', 'GLSL', `
#version 330 core
precision mediump float;
uniform sampler2D tex;
varying vec2 uv;
void main() {
    gl_FragColor = texture2D(tex, uv) * 0.5;
}
`);
add('webserver.pp', 'Puppet', `
class webserver ($port = 80) {
  package { 'nginx': ensure => installed }
  service { 'nginx':
    ensure  => running,
    require => Package['nginx'],
  }
}
`);
add('hello.pp', 'Pascal', `
program Hello;
{$mode objfpc}
uses SysUtils;
procedure Greet(const name: string);
begin
  WriteLn('Hello, ', name);
end;
begin
  Greet('world');
end.
`, ['Greet']);
add('stats.r', 'R', `
library(ggplot2)
summarise_sales <- function(df) {
  aggregate(amount ~ region, data = df, FUN = sum)
}
plot_sales = function(df) ggplot(df, aes(region, amount)) + geom_col()
`, ['summarise_sales', 'plot_sales']);
add('Program.cs', 'C#', `
using System;
namespace Sift.Indexer
{
    public class Program
    {
        public static void Main(string[] args) { Console.WriteLine("hi"); }
        private async Task<int> CountAsync(string path) { return 0; }
    }
}
`, ['Sift.Indexer', 'Program', 'Main', 'CountAsync']);
add('vector.d', 'D', `
module vector;
import std.stdio;
struct Vec2 { float x, y; }
void main() {
    writeln("hello");
}
`);
add('main.d', 'Makefile', `
main.o: main.c \\
 /usr/include/stdio.h \\
 ring.h
ring.h:
`);
add('lib.rs', 'Rust', `
use std::collections::HashMap;
pub struct Index { map: HashMap<String, u32> }
pub trait Searchable { fn search(&self, q: &str) -> Vec<u32>; }
impl Index {
    pub fn new() -> Self { Index { map: HashMap::new() } }
    pub(crate) async fn refresh(&mut self) {}
}
macro_rules! hashmap { () => {}; }
`, ['Index', 'Searchable', 'search', 'new', 'refresh', 'hashmap']);
add('article.cls', 'TeX', `
\\NeedsTeXFormat{LaTeX2e}
\\ProvidesClass{article}[2024/01/01 Custom article class]
\\LoadClass[11pt]{article}
\\newcommand{\\keyword}[1]{\\textbf{#1}}
`);
add('basic.t', 'Perl', `
use strict;
use Test::More tests => 2;
ok(1, 'truth');
is(2 + 2, 4, 'math');
`);
add('server.go', 'Go', `
package main
import "net/http"
type Server struct{ addr string }
func (s *Server) Start() error { return http.ListenAndServe(s.addr, nil) }
func main() { (&Server{":8080"}).Start() }
`, ['Server', 'Start', 'main']);
add('Sorter.kt', 'Kotlin', `
package demo
data class Item(val name: String, val weight: Int)
object Sorter {
    fun sortByWeight(items: List<Item>): List<Item> = items.sortedBy { it.weight }
    suspend fun <T> retry(times: Int, block: suspend () -> T): T = block()
}
`, ['Item', 'Sorter', 'sortByWeight', 'retry']);
add('Shape.swift', 'Swift', `
import Foundation
protocol Shape { func area() -> Double }
struct Circle: Shape {
    let radius: Double
    func area() -> Double { .pi * radius * radius }
    static func unit() -> Circle { Circle(radius: 1) }
}
final class Canvas {}
`, ['Shape', 'area', 'Circle', 'unit', 'Canvas']);
add('worker.rb', 'Ruby', `
require 'json'
module Jobs
  class Worker
    def perform(job_id)
      puts "working #{job_id}"
    end
    def self.queue_name; 'default'; end
    def done?; true; end
  end
end
`, ['Jobs', 'Worker', 'perform', 'queue_name', 'done?']);
add('index.php', 'PHP', `
<?php
namespace App;
final class Router {
    public function dispatch(string $path): void { echo $path; }
    private static function normalise($p) { return trim($p, '/'); }
}
function render_page($name) { include "$name.php"; }
`, ['Router', 'dispatch', 'normalise', 'render_page']);
add('deploy.sh', 'Shell', `
#!/usr/bin/env bash
set -euo pipefail
build_site() {
  npm run build
}
function publish { rsync -a dist/ server:/var/www/; }
build_site && publish
`, ['build_site', 'publish']);
add('backup', 'Python', `
#!/usr/bin/env python3
import shutil
def main():
    shutil.make_archive('backup', 'zip', '.')
main()
`, ['main']);
add('cleanup', 'Shell', `
#!/bin/sh
find /tmp -name '*.tmp' -mtime +7 -delete
`);
add('serve', 'JavaScript', `
#!/usr/bin/env node
const http = require('http');
http.createServer((req, res) => res.end('ok')).listen(8080);
`);
add('rotate', 'Ruby', `
#!/usr/bin/env -S ruby -w
Dir.glob('*.log').each { |f| File.rename(f, f + '.1') }
`);
add('Dockerfile', 'Dockerfile', `
FROM node:22-slim AS build
WORKDIR /app
COPY . .
RUN npm ci && npm run build
FROM nginx:alpine AS runtime
COPY --from=build /app/dist /usr/share/nginx/html
`, ['build', 'runtime']);
add('Dockerfile.dev', 'Dockerfile', `
FROM python:3.12
CMD ["python", "-m", "http.server"]
`);
add('Makefile', 'Makefile', `
CC ?= cc
all: sift
sift: main.o ring.o
\t$(CC) -o $@ $^
clean:
\trm -f *.o sift
.PHONY: all clean
`, ['all', 'sift', 'clean']);
add('CMakeLists.txt', 'CMake', `
cmake_minimum_required(VERSION 3.20)
project(sift C CXX)
function(add_sift_test name)
  add_executable(\${name} \${name}.cpp)
endfunction()
add_sift_test(ring_test)
`, ['add_sift_test']);
add('Gemfile', 'Ruby', `
source 'https://rubygems.org'
gem 'rails', '~> 7.1'
`);
add('go.mod', 'Go Module', `
module example.com/sift

go 1.22
require golang.org/x/text v0.14.0
`);
add('Jenkinsfile', 'Groovy', `
pipeline {
  agent any
  stages { stage('Build') { steps { sh 'make' } } }
}
`);
add('.gitignore', 'Ignore List', `
node_modules/
*.log
`);
add('tsconfig.json', 'JSON with Comments', `
{
  // compiler options
  "compilerOptions": { "strict": true, "target": "ES2022" }
}
`);
add('package.json', 'JSON', `{ "name": "sift", "version": "0.1.0", "type": "module" }\n`);
add('config.yaml', 'YAML', `
server:
  port: 8080
  hosts: [a, b]
`);
add('pyproject.toml', 'TOML', `
[project]
name = "sift"
[tool.ruff]
line-length = 100
`, ['project', 'tool.ruff']);
add('notes.md', 'Markdown', `
# Project notes

## Indexing plan
Some *text* here.

### Open questions ###
`, ['Project notes', 'Indexing plan', 'Open questions']);
add('page.html', 'HTML', `
<!DOCTYPE html>
<html><head><title>Hi</title></head><body><p>Hello</p></body></html>
`);
add('theme.scss', 'SCSS', `
$accent: #36c;
@mixin card($pad: 1rem) { padding: $pad; border-radius: 8px; }
.panel { @include card; color: $accent; }
`, ['card']);
add('analysis.ipynb', 'Jupyter Notebook', `{"cells":[{"cell_type":"code","source":["import pandas as pd\\n","def load():\\n","    return 1\\n"],"outputs":[]}],"metadata":{"kernelspec":{"language":"python","name":"python3"}},"nbformat":4,"nbformat_minor":5}\n`);
add('Tree.hs', 'Haskell', `
module Tree where
data Tree a = Leaf | Node (Tree a) a (Tree a)
insert :: Ord a => a -> Tree a -> Tree a
insert x Leaf = Node Leaf x Leaf
`, ['Tree', 'insert']);
add('kv.ex', 'Elixir', `
defmodule KV.Bucket do
  use Agent
  def start_link(_opts), do: Agent.start_link(fn -> %{} end)
  defp fetch!(bucket, key), do: Agent.get(bucket, &Map.fetch!(&1, key))
end
`, ['KV.Bucket', 'start_link', 'fetch!']);
add('math.erl', 'Erlang', `
-module(math).
-export([fact/1]).
fact(0) -> 1;
fact(N) when N > 0 -> N * fact(N - 1).
`, ['math', 'fact']);
add('core.clj', 'Clojure', `
(ns sift.core (:require [clojure.string :as str]))
(defn tokenize [s] (str/split s #"\\s+"))
(def ^:private stop-words #{"the" "a"})
`, ['tokenize', 'stop-words']);
add('solver.jl', 'Julia', `
module Solver
struct Problem
    n::Int
end
function solve!(p::Problem)
    return p.n
end
end
`, ['Solver', 'Problem', 'solve!']);
add('init.lua', 'Lua', `
local M = {}
function M.setup(opts) M.opts = opts or {} end
local function helper(x) return x * 2 end
M.run = function() return helper(2) end
return M
`, ['M.setup', 'helper', 'M.run']);
add('Geometry.scala', 'Scala', `
package geo
sealed trait Shape
case class Circle(r: Double) extends Shape
object Geometry {
  def area(s: Shape): Double = s match { case Circle(r) => math.Pi * r * r }
}
`, ['Shape', 'Circle', 'Geometry', 'area']);
add('main.dart', 'Dart', `
import 'dart:io';
class Greeter {
  final String name;
  Greeter(this.name);
  void greet() { stdout.writeln('Hello $name'); }
}
void main() { Greeter('x').greet(); }
`);
add('build.zig', 'Zig', `
const std = @import("std");
pub const Options = struct { fast: bool };
pub fn build(b: *std.Build) void { _ = b; }
fn helper() void {}
`, ['Options', 'build', 'helper']);
add('Deploy.ps1', 'PowerShell', `
param([string]$Target = "prod")
function Invoke-Deploy {
    Write-Host "Deploying to $Target"
}
Invoke-Deploy
`, ['Invoke-Deploy']);
add('build.bat', 'Batchfile', `
@echo off
setlocal
if "%1"=="" goto usage
msbuild sift.sln /p:Configuration=%1
:usage
echo usage: build CONFIG
`);
add('main.tf', 'HCL', `
variable "region" { default = "eu-west-1" }
resource "aws_s3_bucket" "site" {
  bucket = "sift-site"
}
`, ['region', 'site']);
add('user.proto', 'Protocol Buffer', `
syntax = "proto3";
message User { int64 id = 1; string name = 2; }
service Users { rpc GetUser (User) returns (User); }
`, ['User', 'Users', 'GetUser']);
add('schema.graphql', 'GraphQL', `
type Query { user(id: ID!): User }
type User { id: ID! name: String }
enum Role { ADMIN USER }
`, ['Query', 'User', 'Role']);
add('App.vue', 'Vue', `
<template><div>{{ msg }}</div></template>
<script setup lang="ts">
const msg = 'hello';
function reset() {}
</script>
`);
add('boot.s', 'Unix Assembly', `
    .text
    .globl _start
_start:
    movl $1, %eax
    int $0x80
`);
add('lexer.l', 'Lex', `
%{
#include <stdio.h>
%}
%%
[0-9]+   { printf("NUM\\n"); }
.        { }
%%
int yywrap(void) { return 1; }
`);
add('legacy_latin1.py', 'Python', 'def caf\u00e9(): pass\n');   // written as latin-1 below -> invalid UTF-8 on purpose
add('vimrc_fragment.txt', 'Vim Help File', `
*sift.txt*  Sift help

Some help text for the plugin.

 vim:tw=78:ts=8:ft=help:norl:
`);
add('wrapper.cgi', 'Python', `
#!/usr/bin/python3.11
print("Content-Type: text/plain\\n")
`);
add('query.inc', 'PHP', `
<?php
function db_connect() { return new PDO('sqlite::memory:'); }
`);
add('shader.frag', 'GLSL', `
#version 450
layout(location = 0) out vec4 color;
void main() { color = vec4(1.0); }
`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'samples_code');
fs.rmSync(ROOT, { recursive: true, force: true });
const manifest = [];
S.forEach(([name, lang, text, symbols], i) => {
  const dir = path.join(ROOT, String(i).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), name === 'legacy_latin1.py' ? Buffer.from(text, 'latin1') : text);
  manifest.push({ dir: String(i).padStart(2, '0'), name, language: lang, symbols: symbols ?? null });
});
fs.writeFileSync(path.join(ROOT, 'manifest.json'), JSON.stringify(manifest, null, 1));
console.log(`${S.length} files, ${new Set(S.map((s) => s[1])).size} languages -> ${ROOT}`);
