// KEEP v1/v2 gradient-boosted forest parsing and evaluation, ported from
// JuliusBrussee/caveman v5.1.0 engine/trim2/model.go (Apache-2.0).
// Tree sums run in tree order over float64 leaves, so raw scores match the
// Go implementation bit for bit (pinned by testdata/parity.bin upstream).
import { gunzipSync } from 'node:zlib';

import { TRIM2_MODEL_GZIP_B64 } from './model-data.ts';
const FEATURE_NAMES: readonly string[] = (
  'bm25 bm25_norm bm25_rank bm25_win_sum cover_win_sum bm25_tail_norm cover cover_idf ' +
  'cover_n cover_maxidf cover_rank cover_tail compound_hits compound_maxlen bigram_hits ' +
  'trigram_hits idf_mean idf_max uniq_frac k_error k_test k_path k_pathline k_heading ' +
  'k_diff k_section k_signature k_jsonkey k_separator k_frame k_kv k_bullet dup tmpl ' +
  'tmpl_first pos_rel pos_head pos_tail n_lines ctx_chars len_chars len_words alnum_frac ' +
  'upper_frac digit_frac indent indent_delta block_start header_dist header_bm25 ' +
  'header_cover nb_bm25_max nb_bm25_mean nb_cover_max nb_compound_max prev_bm25 next_bm25 ' +
  'prev_blank next_blank q_words q_terms q_found ctx_bm25_max para_cover_max sec_cover ' +
  'prf_cover prf_compound ctx_dup_frac ctx_tmpl_ratio ctx_code_frac ctx_diff_frac ' +
  'ctx_json_frac ctx_error_frac ctx_has_gutter ctx_mean_len ctx_bm25_std ctx_bm25_gini ' +
  'ctx_cover_max ctx_len_ratio k_diff_add k_diff_del k_return_ctrl k_import_decl k_comment ' +
  'k_noise_log k_close_punct k_url_sha k_num_outlier k_ansi_ctrl tmpl_rarity tmpl_last ' +
  'dup_first tmpl_run_len bm25_zscore cover_zscore tail_compound_hits exact_case_hits ' +
  'path_basename_hit ident_density rare_term_cnt line_punct_frac dist_to_error ' +
  'dist_to_top_bm25 dist_to_diff_chg block_bm25_max block_error_any sec_bm25_max ' +
  'nb5_bm25_mean nb5_error_cnt prf_error_cover prf_bm25_cover sub_bm25 sub_bm25_norm ' +
  'sub_bm25_rank sub_bm25_zscore sub_bm25_tail_norm sub_header_bm25 sub_nb_bm25_max ' +
  'sub_block_bm25_max line_byte_share block_size_rel sec_size_rel pos_in_block pos_in_sec ' +
  'indent_depth has_query_path_dir q_trigram_sim ctx_sub_bm25_gini q_witness_sum ' +
  'q_witness_max k_waste k_ctrl_guard k_ts_log ctx_grep_frac'
).split(' ');
const STAGE2_FEATURE_NAMES: readonly string[] = (
  's1_prob s1_raw s1_rel_max s1_rank s1_zscore s1_mass_share s1_ctx_mean s1_ctx_max ' +
  's1_ctx_std s1_ctx_p90 s1_prev1 s1_next1 s1_prev2 s1_next2 s1_nb3_max s1_nb3_mean ' +
  's1_hdr_prob s1_block_max s1_cum_mass_above s1_cum_bytes_above s1_entropy s1_top3_mean ' +
  's1_top10_ratio s1_p50 s1_rel_p90 s1_delta_nbr s1_nb7_max s1_nb7_mean s1_nb15_mean ' +
  's1_dist_to_peak s1_dist_to_hot s1_sec_max s1_sec_mean s1_block_mean s1_tmpl_max ' +
  's1_tmpl_rel_max s2_hop2_idf_sum s2_hop2_norm s2_hop2_hits s2_hop2_nb3_max'
).split(' ');

interface ForestNode {
  threshold: number;
  feature: number;
  left: number;
  right: number;
}

export interface Forest {
  roots: Int32Array;
  nodes: ForestNode[];
  leaf: Float64Array;
  stage2: Forest | null;
}

const MAX_NODES = 1 << 24;

/** The float32 just below t: Go's math.Nextafter32(t, -Inf) for t > 0. */
function nextDownFloat32(t: number): number {
  const buf = new DataView(new ArrayBuffer(4));
  buf.setFloat32(0, t, true);
  const bits = buf.getInt32(0, true);
  // Sign-magnitude layout: toward -Infinity decrements a positive pattern
  // and increments a negative pattern (zero steps to the smallest negative).
  buf.setInt32(0, t > 0 ? bits - 1 : t < 0 ? bits + 1 : -2147483647, true);
  return buf.getFloat32(0, true);
}

function parseSingleForest(b: Uint8Array, expectedNames: readonly string[]): Omit<Forest, 'stage2'> {
  if (b.length < 24) throw new Error('trim model header: short buffer');
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const magic = String.fromCharCode(b[0], b[1], b[2], b[3]);
  const version = view.getUint32(4, true);
  const features = view.getUint32(8, true);
  const trees = view.getUint32(12, true);
  const nodeCount = view.getUint32(16, true);
  const leafCount = view.getUint32(20, true);
  if (magic !== 'KEEP' || version !== 1) throw new Error('trim model: bad magic or version');
  const expN = expectedNames.length;
  if (features !== expN || trees === 0 || nodeCount > MAX_NODES || leafCount > MAX_NODES) {
    throw new Error(
      `trim model: ${features} features, ${trees} trees, ${nodeCount} nodes, ${leafCount} leaves (expected ${expN} features)`,
    );
  }
  let size = 24 + 4 * trees + 20 * nodeCount + 8 * leafCount;
  for (const name of expectedNames) size += 2 + name.length;
  if (size !== b.length) throw new Error(`trim model: header implies ${size} bytes, model has ${b.length}`);
  let off = 24;
  const decoder = new TextDecoder();
  for (let i = 0; i < expN; i++) {
    const n = view.getUint16(off, true);
    off += 2;
    const name = decoder.decode(b.subarray(off, off + n));
    off += n;
    if (name !== expectedNames[i]) {
      throw new Error(
        `trim model: feature ${i} is ${JSON.stringify(name)}, package has ${JSON.stringify(expectedNames[i])}`,
      );
    }
  }
  const readInt32s = (count: number): Int32Array => {
    const out = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = view.getInt32(off, true);
      off += 4;
    }
    return out;
  };
  const roots = readInt32s(trees);
  const feature = readInt32s(nodeCount);
  const threshold = new Float64Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    threshold[i] = view.getFloat64(off, true);
    off += 8;
  }
  const left = readInt32s(nodeCount);
  const right = readInt32s(nodeCount);
  const leaf = new Float64Array(leafCount);
  for (let i = 0; i < leafCount; i++) {
    leaf[i] = view.getFloat64(off, true);
    off += 8;
    if (!Number.isFinite(leaf[i])) throw new Error(`trim model: leaf ${i} non-finite`);
  }
  if (off !== b.length) throw new Error(`trim model: ${b.length - off} trailing bytes`);
  const valid = (c: number): boolean => (c >= 0 && c < nodeCount) || (c < 0 && -c - 1 < leafCount);
  for (const c of roots) {
    if (!valid(c)) throw new Error('trim model: root out of range');
  }
  const nodes: ForestNode[] = new Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    if (
      feature[i] < 0 ||
      feature[i] >= expN ||
      !valid(left[i]) ||
      !valid(right[i]) ||
      (left[i] >= 0 && left[i] <= i) ||
      (right[i] >= 0 && right[i] <= i) ||
      !Number.isFinite(threshold[i])
    ) {
      throw new Error(`trim model: node ${i} out of range`);
    }
    let t = Math.fround(threshold[i]);
    if (t > threshold[i]) t = nextDownFloat32(t);
    nodes[i] = { threshold: t, feature: feature[i], left: left[i], right: right[i] };
  }
  return { roots, nodes, leaf };
}

/** Decode a KEEP v1 or v2 model buffer (v2: stage-1 forest + stage-2 forest). */
export function parseModel(b: Uint8Array): Forest {
  if (b.length < 8) throw new Error('trim model header: short buffer');
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const magic = String.fromCharCode(b[0], b[1], b[2], b[3]);
  const version = view.getUint32(4, true);
  if (magic !== 'KEEP' || (version !== 1 && version !== 2)) {
    throw new Error('trim model: bad magic or version');
  }
  if (version === 2) {
    const len1 = view.getUint32(8, true);
    const len2 = view.getUint32(12, true);
    if (16 + len1 + len2 !== b.length) {
      throw new Error(`trim v2 size mismatch: ${len1}+${len2}+16 != ${b.length}`);
    }
    const s1 = parseSingleForest(b.subarray(16, 16 + len1), FEATURE_NAMES);
    const s2 = parseSingleForest(b.subarray(16 + len1), [...FEATURE_NAMES, ...STAGE2_FEATURE_NAMES]);
    return { ...s1, stage2: { ...s2, stage2: null } };
  }
  return { ...parseSingleForest(b, FEATURE_NAMES), stage2: null };
}

/** Raw tree-sum score for one feature row (Go: Forest.raw). */
export function forestRaw(m: Forest, row: ArrayLike<number>): number {
  let sum = 0;
  for (const root of m.roots) {
    let i = root;
    while (i >= 0) {
      const nd = m.nodes[i];
      if (nd.feature >= row.length) return 0;
      i = row[nd.feature] <= nd.threshold ? nd.left : nd.right;
    }
    sum += m.leaf[-i - 1];
  }
  return sum;
}

/** Sigmoid keep probability for one feature row (Go: Forest.probability). */
export function forestProbability(m: Forest, row: ArrayLike<number>): number {
  return 1 / (1 + goExp(-forestRaw(m, row)));
}

// goExp/expmulti are Go math.Exp's portable code (BSD-style license; the
// FreeBSD e_exp.c notice rides along in model.go upstream). A bit-exact
// port: score thresholds elsewhere in trim-2 assume these outputs.

function goExpmulti(hi: number, lo: number, k: number): number {
  const P1 = 1.66666666666666657415e-1;
  const P2 = -2.77777777770155933842e-3;
  const P3 = 6.61375632143793436117e-5;
  const P4 = -1.6533902205465251539e-6;
  const P5 = 4.13813679705723846039e-8;
  const r = hi - lo;
  const t = r * r;
  const c = r - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  const y = 1 - (lo - (r * c) / (2 - c) - hi);
  return y * 2 ** k;
}

export function goExp(x: number): number {
  const Ln2Hi = 6.9314718036912381649e-1;
  const Ln2Lo = 1.90821492927058770002e-10;
  const Log2e = 1.442695040888963387;
  const Overflow = 7.09782712893383973096e2;
  const Underflow = -7.4513321910194110842e2;
  const NearZero = 1 / (1 << 28);
  if (Number.isNaN(x)) return x;
  if (x > Overflow) return Infinity;
  if (x < Underflow) return 0;
  if (-NearZero < x && x < NearZero) return 1 + x;
  let k = 0;
  if (x < 0) k = Math.trunc(Log2e * x - 0.5);
  else if (x > 0) k = Math.trunc(Log2e * x + 0.5);
  const hi = x - k * Ln2Hi;
  const lo = k * Ln2Lo;
  return goExpmulti(hi, lo, k);
}

let loaded: Forest | null = null;
let loadError: Error | null = null;

/** The embedded v5.1.0 model, decoded once per process (Go: model()). */
export function embeddedModel(): Forest {
  if (loadError) throw loadError;
  if (!loaded) {
    try {
      loaded = parseModel(new Uint8Array(gunzipSync(Buffer.from(TRIM2_MODEL_GZIP_B64, 'base64'))));
    } catch (e) {
      loadError = e instanceof Error ? e : new Error(String(e));
      throw loadError;
    }
  }
  return loaded;
}
