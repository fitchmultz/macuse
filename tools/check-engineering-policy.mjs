#!/usr/bin/env node
import { checkPolicyConfig } from "./engineering-policy-config.mjs";
import { checkCoverage, projectFiles } from "./engineering-policy-coverage.mjs";
import { checkDirectives, loadWaivers } from "./engineering-policy-directives.mjs";

const files = projectFiles();
const waivers = loadWaivers();
checkPolicyConfig(waivers);
checkCoverage(files);
checkDirectives(files, waivers);
console.log("Engineering policy, project coverage, waivers, and directive inventory verified.");
