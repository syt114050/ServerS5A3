/** 物品品质（稀有度）下标 —— 与 PVF 资源里的 rarity 字段一一对应。
 *
 * 名字沿用物品目录页既有的叫法，两处必须一致：同一个数字在不同页面显示成
 * 两个名字，管理员会对不上号。新增档位只在这里加，别在页面里另写一份。
 */
export const RARITY_NAMES = ["普通", "高级", "稀有", "神器", "史诗", "勇者", "传说"];

/** 下拉框用：第一项是「全部」，值 -1 与筛选逻辑里的「不筛选」对齐。 */
export const RARITY_OPTIONS = [
  { value: -1, label: "全部品质" },
  ...RARITY_NAMES.map((label, value) => ({ value, label })),
];

/** 越界（PVF 里出现过更大的值）时退回数字，不假装认识它。 */
export function rarityName(index: number) {
  return RARITY_NAMES[index] ?? `稀有度 ${index}`;
}
