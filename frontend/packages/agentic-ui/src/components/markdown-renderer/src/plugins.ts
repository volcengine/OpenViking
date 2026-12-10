/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Root } from "mdast";

export enum SourcePluginPriority {
  BeforeAll = -1,
  Normal = 0,
  AfterAll = 1,
}

export interface SourcePluginConfig {
  fixEndingOnly?: boolean;
  priority?: SourcePluginPriority;
}

export interface SourcePluginModifierParams {
  source: string;
}

export type SourcePluginModifier = (
  params: SourcePluginModifierParams,
) => string;

export type SourcePluginHookFunctionType = (value: string) => void;

export interface ISourcePlugin {
  name: string;
  config: SourcePluginConfig;
  modifier: SourcePluginModifier | SourcePluginModifier[];
  before: SourcePluginHookFunctionType;
  after: SourcePluginHookFunctionType;
  beforeEach: SourcePluginHookFunctionType;
  afterEach: SourcePluginHookFunctionType;
}

export abstract class BaseSourcePlugin implements ISourcePlugin {
  abstract name: string;

  config: SourcePluginConfig = {};

  abstract modifier: SourcePluginModifier | SourcePluginModifier[];

  before = () => {};

  after = () => {};

  beforeEach = () => {};

  afterEach = () => {};
}

export enum AstPluginPriority {
  BeforeAll = -2,
  Before = -1,
  Normal = 0,
  After = 1,
  AfterAll = 2,
}

export interface AstPluginConfig {
  fixEndingOnly?: boolean;
  priority?: AstPluginPriority;
}

export interface AstPluginModifierParams {
  source: string;
  enabledHtmlTags?: string[] | boolean;
  fixEnding?: boolean;
}

export type AstPluginModifier = (
  ast: Root,
  params: AstPluginModifierParams,
) => Root | void;

export type AstPluginHookFunctionType = (ast: Root) => void;

export interface IAstPlugin {
  name: string;
  config: AstPluginConfig;
  modifier: AstPluginModifier | AstPluginModifier[];
  before: AstPluginHookFunctionType;
  after: AstPluginHookFunctionType;
  beforeEach: AstPluginHookFunctionType;
  afterEach: AstPluginHookFunctionType;
}

export abstract class BaseAstPlugin implements IAstPlugin {
  abstract name: string;

  config: AstPluginConfig = {};

  abstract modifier: AstPluginModifier | AstPluginModifier[];

  before = () => {};

  after = () => {};

  beforeEach = () => {};

  afterEach = () => {};
}

export type SourcePluginsInput =
  | ISourcePlugin[]
  | ((current: ISourcePlugin[]) => ISourcePlugin[]);

export type AstPluginsInput =
  | IAstPlugin[]
  | ((current: IAstPlugin[]) => IAstPlugin[]);
