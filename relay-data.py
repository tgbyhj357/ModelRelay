"""Bounded CSV operations. Only input is JSON on stdin, only file is result.csv."""
import csv
import io
import json
import re
import sys
from decimal import Decimal, getcontext
from operator import ge, gt, le, lt

getcontext().prec = 48
LIMIT = 1_000_000
COMPARISONS = {"gt": gt, "gte": ge, "lt": lt, "lte": le}
NUMBER = re.compile(r"[+-]?(?:[0-9]{1,30}(?:\.[0-9]{1,12})?|\.[0-9]{1,12})")


class Invalid(Exception):
    pass


def require(ok, message):
    if not ok:
        raise Invalid(message)


def keys(obj, allowed, label):
    require(isinstance(obj, dict), label + " 必须是 JSON 对象。")
    require(not obj.keys() - set(allowed.split()), label + " 只支持 " + allowed + "。")


def array(params, name, maximum):
    value = params.get(name, [])
    require(isinstance(value, list) and len(value) <= maximum, f"{name} 必须是至多 {maximum} 项的数组。")
    return value


def label_ok(name):
    return isinstance(name, str) and 0 < len(name) <= 64 and name.isprintable() and name == name.strip()


def field(name, columns):
    require(label_ok(name), "请填写 1 至 64 字的字段名。")
    if name not in columns:
        raise Invalid(f"找不到字段「{name}」。可用字段为 " + "、".join(columns)[:320] + "。")
    return name


def fields(params, key, columns, maximum):
    names = [field(n, columns) for n in array(params, key, maximum)]
    require(len(names) == len(set(names)), f"{key} 中不能重复指定同一字段。")
    return names


def number(text, source, name):
    text = text.strip()
    require(NUMBER.fullmatch(text), f"{source}字段「{name}」需要纯数字，整数最多 30 位，小数最多 12 位，不接受空值、单位或分隔符。")
    return Decimal(text)


def parse(material, mode):
    require(mode in ("auto", "csv", "tsv"), "delimiter 应为 auto、csv 或 tsv。")
    require("\x00" not in material, "表格含空字符，请清理后重试。")
    stream = io.StringIO(material.lstrip("\ufeff"), newline="")
    if mode == "auto":
        head = re.sub(r'"(?:[^"]|"")*"', "", stream.readline())
        mode = "tsv" if head.count("\t") > head.count(",") else "csv"
        stream.seek(0)
    reader = csv.reader(stream, delimiter="\t" if mode == "tsv" else ",", strict=True)
    header = [s.strip() for s in next(reader, [])]
    require(1 <= len(header) <= 64 and all(map(label_ok, header)),
            "请提供首行表头，最多 64 列，每列名称为 1 至 64 个可打印字符。")
    require(len(set(header)) == len(header), "表头有同名列，请先区分字段名。")
    rows = []
    for row in reader:
        if not row:
            continue
        line = reader.line_num
        require(len(row) == len(header), f"第 {line} 行列数与表头不一致，请检查分隔符或引号。")
        require(all(len(s) <= 4096 for s in row), f"第 {line} 行有单元格超过 4096 字符。")
        require(len(rows) < 10_000, "表格最多支持 10,000 行数据。")
        rows.append((line, dict(zip(header, row))))
    return mode, header, rows


def matches(line, row, rule):
    name, op, value = rule
    data = row[name]
    if op in COMPARISONS:
        return COMPARISONS[op](number(data, f"第 {line} 行", name), value)
    if op == "contains":
        return value in data
    return data == value if op == "eq" else data != value


def filter_rows(params, header, rows):
    rules = []
    for item in array(params, "filters", 12):
        keys(item, "field op value", "filters 每项")
        name = field(item.get("field"), header)
        op = item.get("op")
        require(op in ("eq", "ne", "contains", "gt", "gte", "lt", "lte"),
                "筛选条件 op 应为 eq、ne、contains、gt、gte、lt 或 lte。")
        value = item.get("value")
        require(type(value) in (str, int, Decimal) and len(str(value)) <= 256,
                "筛选值 value 应为最多 256 字符的文本或数字。")
        value = str(value)
        rules.append((name, op, number(value, "筛选条件", name) if op in COMPARISONS else value))
    selected = [(line, row) for line, row in rows if all(matches(line, row, rule) for rule in rules)]
    dedupe = fields(params, "dedupe", header, 64)
    if not dedupe:
        return len(selected), selected
    kept = {}
    for entry in selected:
        kept.setdefault(tuple(entry[1][k] for k in dedupe), entry)
    return len(selected), list(kept.values())


def aggregate(params, header, rows):
    groups = fields(params, "groupBy", header, 8)
    metrics = []
    columns = groups.copy()
    for item in array(params, "metrics", 12):
        keys(item, "op field as", "metrics 每项")
        op = item.get("op")
        require(op in ("count", "sum", "avg", "min", "max"), "统计 op 应为 count、sum、avg、min 或 max。")
        require(op != "count" or "field" not in item, "count 直接统计行数，请去掉 field。")
        name = None if op == "count" else field(item.get("field"), header)
        alias = item.get("as", op if name is None else op + "_" + name)
        require(label_ok(alias) and alias not in columns, "统计结果列名 as 必须唯一且为 1 至 64 个可打印字符。")
        columns.append(alias)
        metrics.append((op, name, alias))
    if not metrics:
        require(not groups, "groupBy 需要配套的 metrics，例如 [{\"op\":\"count\"}]。")
        return header, rows
    buckets = {} if groups else {(): []}
    for line, row in rows:
        buckets.setdefault(tuple(row[k] for k in groups), []).append((line, row))
    output = []
    for index, (group, items) in enumerate(buckets.items(), 1):
        row = dict(zip(groups, group))
        for op, name, alias in metrics:
            if op == "count":
                row[alias] = str(len(items))
                continue
            nums = [number(r[name], f"第 {n} 行", name) for n, r in items]
            if not nums and op != "sum":
                row[alias] = ""
                continue
            if op == "sum":
                value = sum(nums, Decimal(0))
            elif op == "avg":
                value = (sum(nums) / len(nums)).quantize(Decimal("0.000000000001")).normalize()
            else:
                value = min(nums) if op == "min" else max(nums)
            row[alias] = format(value, "f")
        output.append((index, row))
    return columns, output


def sanitize(value):
    # Quoting alone does not stop spreadsheets from evaluating formula cells.
    first = value.lstrip().lstrip("\ufeff").lstrip()
    if value.startswith(("\t", "\r", "\n")) or (
        first.startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")) and not NUMBER.fullmatch(first)
    ):
        return "'" + value
    return value


def write_result(columns, rows):
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer, quoting=csv.QUOTE_ALL)
    escaped = 0
    expected = []
    for row in [columns] + [[r[key] for key in columns] for _, r in rows]:
        safe = [sanitize(value) for value in row]
        escaped += sum(a != b for a, b in zip(row, safe))
        expected.append(safe)
        writer.writerow(safe)
        require(buffer.tell() <= LIMIT, "结果过大，请减少行数或字段数。")
    payload = buffer.getvalue().encode("utf-8-sig")
    require(len(payload) <= LIMIT, "结果超过 1 MB，请减少行数或字段数。")
    with open("result.csv", "xb") as f:
        f.write(payload)
    with open("result.csv", encoding="utf-8-sig", newline="") as f:
        require(list(csv.reader(f, strict=True)) == expected, "CSV 回读内容与计算结果不一致。")
    return escaped, expected


def process(data):
    params = data["params"]
    keys(params, "delimiter filters dedupe groupBy metrics select sort", "数据参数")
    mode, header, original = parse(data["material"], params.get("delimiter", "auto"))
    matched, kept = filter_rows(params, header, original)
    columns, rows = aggregate(params, header, kept)
    for item in reversed(array(params, "sort", 6)):
        keys(item, "field numeric desc", "sort 每项")
        name = field(item.get("field"), columns)
        desc, numeric = item.get("desc", False), item.get("numeric", False)
        require(type(numeric) is bool and type(desc) is bool, "numeric 和 desc 请传 true 或 false。")

        def sort_key(entry):
            line, row = entry
            value = row[name]
            if not numeric:
                return value
            if params.get("metrics") and name not in params.get("groupBy", []):
                return Decimal(value or "0")
            return number(value, f"第 {line} 行", name)

        rows.sort(key=sort_key, reverse=desc)
    columns = fields(params, "select", columns, 64) or columns
    escaped, result = write_result(columns, rows)
    preview = []
    clipped = False
    for row in result[1:6]:
        sample = [v if len(v) <= 100 else v[:99] + "…" for v in row]
        if len(json.dumps(preview + [sample], ensure_ascii=False)) > 2400:
            clipped = True
            break
        preview.append(sample)
        clipped |= row != sample
    summary = f"输入 {len(original)} 行，筛选命中 {matched} 行，保留 {len(kept)} 行，输出 {len(rows)} 行 {len(columns)} 列，CSV 回读一致。"
    if escaped:
        summary += f"已对 {escaped} 个潜在公式单元格添加文本前缀。"
    return dict(rows=len(original), matched=matched, unique=len(kept),
                outputRows=len(rows), columns=result[0], delimiter=mode,
                preview=preview, previewTruncated=clipped or len(rows) > len(preview),
                escapedCells=escaped, summary=summary, verified=True)


if __name__ == "__main__":
    try:
        incoming = sys.stdin.buffer.read(700_001)
        require(len(incoming) <= 700_000, "数据请求过大。")
        output = process(json.loads(incoming.decode("utf-8"), parse_float=Decimal))
    except Invalid as error:
        output = {"error": str(error)}
    except (csv.Error, UnicodeError):
        output = {"error": "表格字符或引号无效，请检查编码与分隔符。"}
    except OSError:
        output = {"error": "无法在独立目录写入并核对 result.csv。"}
    except Exception:
        output = {"error": "表格处理失败，请核对数据和操作参数。"}
    sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode("utf-8", "replace"))
