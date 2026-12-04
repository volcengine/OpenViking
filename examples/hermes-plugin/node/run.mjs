#!/usr/bin/env node
import { runHookProcess } from "../shared/flow/entry.mjs";
import host from "./host.mjs";
await runHookProcess(host);
