#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# Copyright 2026 JesseFather
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""
nft-compare.py — 规则集「非干扰」比对

用途
----
比较部署前后两份 `nft -j list ruleset` 快照，剥掉本系统新增的
`inet slurmate` 表之后，其余部分必须逐条完全一致。

判定档位
--------
    SAME        剥掉本系统表后完全一致
    ALIEN       出现本系统不应造成的差异，必须人工检查
    REORDER     多重集相同但顺序不同，必须人工检查
    NOSNAPSHOT  快照文件缺失或为空，无法证明非干扰，必须当作失败
    TEXTMODE    快照不是合法 JSON，无法证明非干扰，必须当作失败
"""

import json
import sys
from collections import Counter

KINDS = ("table", "chain", "rule", "set", "map", "element", "flowtable")
OUR_FAMILY = "inet"
OUR_TABLE = "slurmate"


def load(path):
    """返回列表，或 None 表示【读不到/无法解析】。

    注意：空文件返回 None 而不是 []。空文件意味着快照根本没取到，
    把它当成"空规则集"会让两份失败的空快照被判为 SAME（假绿）。
    """
    try:
        with open(path, encoding="utf-8") as f:
            raw = f.read().strip()
    except OSError:
        return None
    if not raw:
        return None
    try:
        d = json.loads(raw)
    except ValueError:
        return None
    if isinstance(d, dict):
        items = d.get("nftables")
        return items if isinstance(items, list) else None
    return d if isinstance(d, list) else None


def norm(items):
    """规范化成 [(kind, 规范化JSON)]，剔除属于本系统表的项，忽略 handle。"""
    out = []
    for it in items:
        if not isinstance(it, dict):
            out.append(("other", json.dumps(it, sort_keys=True, ensure_ascii=False)))
            continue
        if "metainfo" in it:
            continue                        # 版本号之类，与规则无关
        handled = False
        for kind in KINDS:
            if kind not in it:
                continue
            body = it[kind]
            if not isinstance(body, dict):
                break
            fam = body.get("family")
            tbl = body.get("name") if kind == "table" else body.get("table")
            if fam == OUR_FAMILY and tbl == OUR_TABLE:
                handled = True              # 本系统新增的整张表，跳过
                break
            b = dict(body)
            b.pop("handle", None)           # handle 会因增删而变，比较时忽略
            out.append((kind, json.dumps(b, sort_keys=True, ensure_ascii=False)))
            handled = True
            break
        if not handled:
            out.append(("other", json.dumps(it, sort_keys=True, ensure_ascii=False)))
    return out


def compare(before_path, after_path):
    a, b = load(before_path), load(after_path)
    # 任一份读不到/不是合法 JSON 时无法证明非干扰。绝不能返回 SAME。
    if a is None or b is None:
        return "NOSNAPSHOT", []
    na, nb = norm(a), norm(b)
    if na == nb:
        return "SAME", []

    # 用 Counter 做多重集比较（含重复次数），而不是 set。
    # 集合比较有个致命盲区：规则【重排】和【重复次数变化】都看不见，
    # 而 nftables 链内的顺序是有语义的（drop 放在 accept 前后是真实的行为变更）。
    ca, cb = Counter(na), Counter(nb)
    diff = sorted((ca - cb).elements()) + sorted((cb - ca).elements())
    if not diff:
        # 多重集相同但顺序不同，判为异常。
        return "REORDER", []
    return "ALIEN", diff


def selftest():
    """用合成样例验证各档判定都正确。"""
    FAILS = []
    CASES = []

    def ruleset(extra=(), include_ours=True, mutate=None):
        items = [
            {"metainfo": {"version": "1.0.9", "json_schema_version": 1}},
            {"table": {"family": "inet", "name": "filter", "handle": 1}},
            {"chain": {"family": "inet", "table": "filter", "name": "output",
                       "handle": 1, "type": "filter", "hook": "output",
                       "prio": 0, "policy": "accept"}},
        ]
        for i, r in enumerate(extra):
            items.append({"rule": {"family": "inet", "table": "filter",
                                   "chain": "output", "handle": 100 + i,
                                   "expr": r, "comment": r[0]}})
        if include_ours:
            items += [
                {"table": {"family": "inet", "name": "slurmate", "handle": 9}},
                {"chain": {"family": "inet", "table": "slurmate", "name": "output",
                           "handle": 9, "type": "filter", "hook": "output",
                           "prio": 0, "policy": "accept"}},
                {"rule": {"family": "inet", "table": "slurmate", "chain": "output",
                          "handle": 90, "expr": [1],
                          "comment": "slurmate-sess-1001-5712-55017"}},
            ]
        if mutate:
            mutate(items)
        return {"nftables": items}

    import os
    import shutil
    import tempfile
    d = tempfile.mkdtemp(prefix="nftcmp-")
    p, q = os.path.join(d, "a.json"), os.path.join(d, "b.json")

    def case(desc, before, after, want):
        if isinstance(before, str):
            open(p, "w").write(before)
        else:
            json.dump(before, open(p, "w"))
        if isinstance(after, str):
            open(q, "w").write(after)
        else:
            json.dump(after, open(q, "w"))
        got = compare(p, q)[0]
        mark = "PASS" if got == want else "FAIL"
        if got != want:
            FAILS.append(desc)
        CASES.append(desc)
        print("  [%s] %-34s 期望 %-10s 实得 %s" % (mark, desc, want, got))

    # 正常情形
    case("只新增本系统的表", ruleset(include_ours=False),
         ruleset(include_ours=True), "SAME")
    case("handle 变化不算差异",
         ruleset(include_ours=False),
         ruleset(include_ours=True, mutate=lambda it: it[1]["table"].update(handle=777)),
         "SAME")

    # 必须抓住的：对别的表的规则级改动
    case("往别人的表塞规则",
         ruleset(),
         ruleset(include_ours=True,
                 mutate=lambda it: it.append({"rule": {
                     "family": "inet", "table": "filter", "chain": "output",
                     "handle": 50, "expr": [2], "comment": "new-rule"}})),
         "ALIEN")
    case("改别人的表已有规则",
         ruleset(extra=[["base-lo"]]),
         ruleset(extra=[["base-lo"]], include_ours=True,
                 mutate=lambda it: it[3]["rule"].update(expr=[777])),
         "ALIEN")
    case("删别人的表已有规则",
         ruleset(extra=[["base-lo"], ["base-established"]]),
         ruleset(extra=[["base-lo"]], include_ours=True), "ALIEN")
    case("改规则的 comment 也算差异",
         ruleset(extra=[["base-lo"]]),
         ruleset(extra=[["base-lo"]], include_ours=True,
                 mutate=lambda it: it[3]["rule"].update(comment="changed")),
         "ALIEN")
    case("篡改他人链策略",
         ruleset(),
         ruleset(include_ours=True,
                 mutate=lambda it: it[2]["chain"].update(policy="drop")),
         "ALIEN")
    case("多出陌生表",
         ruleset(),
         ruleset(include_ours=True,
                 mutate=lambda it: it.append(
                     {"table": {"family": "ip", "name": "evil", "handle": 42}})),
         "ALIEN")
    case("本系统的规则跑到别人表里",
         ruleset(),
         ruleset(include_ours=True,
                 mutate=lambda it: it.append({"rule": {
                     "family": "inet", "table": "filter", "chain": "output",
                     "handle": 70, "expr": [4],
                     "comment": "slurmate-sess-1001-5712-55017"}})),
         "ALIEN")

    # 无法证明的情形：绝不能判 SAME
    case("两份空快照（快照失败）", "", "", "NOSNAPSHOT")
    case("一份为空", ruleset(), "", "NOSNAPSHOT")
    case("非 JSON 输入", "table inet filter { }", ruleset(), "NOSNAPSHOT")
    case("缺 nftables 键", '{"foo":1}', ruleset(), "NOSNAPSHOT")

    # 边界
    case("本系统表消失（ACL 失效，但没干扰别人）",
         ruleset(include_ours=True), ruleset(include_ours=False), "SAME")
    case("两份完全相同的空规则集",
         {"nftables": [{"metainfo": {"version": "1.0.9"}}]},
         {"nftables": [{"metainfo": {"version": "1.0.9"}}]}, "SAME")

    # 顺序与重复次数（用 set 比较的话，这两类完全看不见）
    def reorder(items):
        # 把前两条规则对调（内容不变，只改顺序）
        items[2], items[3] = items[3], items[2]

    case("纯重排规则（多重集相同、顺序不同）",
         ruleset(extra=[["rule-a"], ["rule-b"]]),
         ruleset(extra=[["rule-a"], ["rule-b"]],
                 include_ours=True, mutate=reorder),
         "REORDER")
    case("重排基础规则",
         ruleset(extra=[["base-lo"], ["base-established"]]),
         ruleset(extra=[["base-established"], ["base-lo"]],
                 include_ours=True),
         "REORDER")
    case("删除一条重复规则（多重集变化）",
         ruleset(extra=[["rule-a"], ["rule-a"]]),
         ruleset(extra=[["rule-a"]], include_ours=True),
         "ALIEN")
    case("新增一条重复规则",
         ruleset(extra=[["rule-a"]]),
         ruleset(extra=[["rule-a"], ["rule-a"]],
                 include_ours=True),
         "ALIEN")

    shutil.rmtree(d, ignore_errors=True)
    print("\n  自测：%d/%d 通过" % (len(CASES) - len(FAILS), len(CASES)))
    for f in FAILS:
        print("    失败: %s" % f)
    return 1 if FAILS else 0


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--selftest":
        return selftest()
    if len(sys.argv) != 3:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    verdict, diff = compare(sys.argv[1], sys.argv[2])
    print(verdict)
    for item in diff[:20]:
        print("    %s %s" % (item[0], item[1][:200]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
