/*
 * Streaming Analyzer — コレクター定義の登録先（docs/architecture.md §3.2）
 *
 * collectors/<id>/def.js が SA.registry.register() で自分を登録し、
 * コア（bridge / overlay / options / report）は id で引いて使う。
 */
(() => {
  const SA = (globalThis.SA ||= {});
  if (SA.registry) return;

  /** @type {Map<string, object>} */
  const defs = new Map();
  const ID = /^[a-z][a-z0-9-]{0,15}$/;

  SA.registry = Object.freeze({
    register(def) {
      if (!def || !ID.test(def.id)) throw new Error('collector id が不正です: ' + def?.id);
      if (defs.has(def.id)) return; // 同一フレームへの二重注入
      defs.set(def.id, { ...def });
    },
    /**
     * 登録済みの定義に後から部品を足す。小窓の描画（view.js）のように、
     * 設定画面では読み込まない部品を別ファイルに分けるために使う。既存のキーは上書きしない。
     */
    extend(id, props) {
      const def = defs.get(id);
      if (!def) throw new Error('未登録の collector です: ' + id);
      for (const [k, v] of Object.entries(props)) if (!(k in def)) def[k] = v;
    },
    get(id) {
      return defs.get(id) || null;
    },
    has(id) {
      return defs.has(id);
    },
    /** 登録順（manifest に並べた順）で返す */
    list() {
      return [...defs.values()];
    },
  });
})();
