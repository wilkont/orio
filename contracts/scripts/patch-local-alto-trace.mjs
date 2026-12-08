// Builds a local compatibility candidate from one byte-pinned upstream image.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const root = '/app/src/esm/rpc/validation/';
const tracerPath = root + 'BundlerCollectorTracerV07.js';
const validatorPath = root + 'SafeValidator.js';
async function pinned(path, expected) {
  const bytes = await readFile(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, `Unexpected upstream file at ${path}`);
  return bytes.toString('utf8');
}
const tracer = await pinned(tracerPath, 'fb67a95949f4df6337139e760205716c1b94f54b1dfccd49d542d02c67c4558e');
const validator = await pinned(validatorPath, 'e9f3575ff7041d0448ab17753f75e15ae15a4c0638199edc481bf0170b7c76a4');

// The root output is distinct from the expected inner DelegateAndRevert frame.
const originalCollector = 'result(_ctx, _db) {\n            return {';
const candidateTracer = tracer.replace(originalCollector,
  `result(ctx, _db) {
            return {
                validationRootOutput: ctx.error == null && ctx.output != null ? toHex(ctx.output) : null,`);
assert.notEqual(tracer, candidateTracer);

const v07Start = validator.indexOf('async getValidationResultWithTracerV07(');
const before = validator.indexOf('        const lastResult = tracerResult.calls.slice(-1)[0]', v07Start);
const after = validator.indexOf('        const mergedValidation = ', before);
assert(v07Start > 0 && before > v07Start && after > before);
assert(validator.slice(before, after).includes('const validationResult = args[0]'));
const updated = validator.slice(0, before) +
  `        const output = tracerResult.validationRootOutput;
        if (typeof output !== "string" || output.length > 16386 || !/^0x(?:[0-9a-f]{2})+$/.test(output)) {
            throw new RpcError("Invalid root validation simulation result", ERC7769Errors.SimulateValidation);
        }
        const validationResult = decodeFunctionResult({
            abi: pimlicoSimulationsAbi,
            functionName: "simulateValidation",
            data: output
        });
` + validator.slice(after);
const candidateValidator = updated.replace('import { decodeErrorResult, encodeDeployData,',
  'import { decodeErrorResult, decodeFunctionResult, encodeDeployData,');
assert.notEqual(updated, candidateValidator);
await writeFile(tracerPath, candidateTracer);
await writeFile(validatorPath, candidateValidator);
