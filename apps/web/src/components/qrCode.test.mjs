import test from "node:test";
import assert from "node:assert/strict";
import { encodeQrMatrix } from "./qrCode.ts";

test("QR 编码生成合法方形矩阵并保留三处 7x7 定位框与暗模块", () => {
  const matrix = encodeQrMatrix("https://aster.example.com");
  const n = matrix.length;
  assert.ok(n >= 21 && (n - 21) % 4 === 0, `unexpected QR dimension: ${n}`);
  for (const row of matrix) assert.equal(row.length, n);

  const checkFinder = (top, left) => {
    for (let dy = 0; dy < 7; dy += 1) {
      for (let dx = 0; dx < 7; dx += 1) {
        const expected = dy === 0 || dy === 6 || dx === 0 || dx === 6 || (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4);
        assert.equal(matrix[top + dy][left + dx], expected, `finder mismatch at (${top + dy},${left + dx})`);
      }
    }
  };
  checkFinder(0, 0);
  checkFinder(0, n - 7);
  checkFinder(n - 7, 0);
  // Dark module invariant at (4*version + 9, 8) === (n - 8, 8)
  assert.equal(matrix[n - 8][8], true);

  // Deterministic across repeated invocations
  assert.deepEqual(encodeQrMatrix("https://aster.example.com"), matrix);
});

test("QR 编码拒绝空字符串或超长 URL", () => {
  assert.throws(() => encodeQrMatrix(""));
  assert.throws(() => encodeQrMatrix("https://example.com/" + "a".repeat(300)));
});
