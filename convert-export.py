#!/usr/bin/env python3
"""
convert-export.py — Convert OpenAI ChatGPT data export to Markdown ZIP

Usage:
    python convert-export.py <export.zip> [OPTIONS]

Options:
    --filter KEYWORD     Only include conversations whose title contains KEYWORD (case-insensitive)
    --after  YYYY-MM-DD  Only include conversations created on/after this date
    --before YYYY-MM-DD  Only include conversations created before this date
    --out    OUTPUT.zip  Output filename (default: chatgpt-converted-YYYY-MM-DD.zip)
    -h, --help           Show usage
"""

import argparse
import io
import json
import os
import re
import sys
import zipfile
from datetime import datetime, timezone


# ---------------------------------------------------------------------------
# Node-graph traversal helpers
# ---------------------------------------------------------------------------

def find_leaf_node(mapping: dict) -> str | None:
    """
    Find the leaf node: a node whose ID is not referenced as a parent by any
    other node. When multiple leaves exist, pick the one with the latest
    create_time.
    """
    all_ids = set(mapping.keys())
    referenced_as_parent = set()
    for node in mapping.values():
        for child_id in node.get("children", []):
            referenced_as_parent.add(child_id)

    # Nodes that are not children of anyone — but wait, leaf = not a parent
    # i.e. no other node has this node as their parent.
    # Equivalently: IDs in mapping whose ID never appears in any children list.
    leaf_candidates = []
    for node_id, node in mapping.items():
        if node_id not in referenced_as_parent:
            # Skip root-like sentinel nodes with no message
            if node.get("message") is not None:
                leaf_candidates.append(node)

    if not leaf_candidates:
        # Fallback: any node not in referenced_as_parent, even without message
        for node_id, node in mapping.items():
            if node_id not in referenced_as_parent:
                leaf_candidates.append(node)

    if not leaf_candidates:
        return None

    def node_time(n):
        msg = n.get("message") or {}
        return msg.get("create_time") or 0.0

    leaf_candidates.sort(key=node_time, reverse=True)
    return leaf_candidates[0]["id"]


def build_linear_thread(mapping: dict, current_node_id: str) -> list[dict]:
    """
    Walk parent pointers from the leaf node back to the root, collecting
    messages along the way, then reverse for chronological order.

    Returns list of {role, text, create_time}.
    """
    messages = []
    visited = set()
    node_id = current_node_id

    while node_id and node_id not in visited:
        visited.add(node_id)
        node = mapping.get(node_id)
        if not node:
            break

        msg = node.get("message")
        if msg:
            author = msg.get("author") or {}
            role = author.get("role", "")
            content = msg.get("content") or {}
            content_type = content.get("content_type", "")
            parts = content.get("parts") or []

            if role in ("user", "assistant") and content_type == "text":
                text = "\n".join(str(p) for p in parts if p)
                if text.strip():
                    messages.append({
                        "role": role,
                        "text": text.strip(),
                        "create_time": msg.get("create_time"),
                    })

        node_id = node.get("parent")

    messages.reverse()
    return messages


# ---------------------------------------------------------------------------
# Markdown generation
# ---------------------------------------------------------------------------

def format_timestamp(ts: float | None) -> str:
    if ts is None:
        return "Unknown"
    try:
        dt = datetime.fromtimestamp(ts, tz=timezone.utc)
        return dt.strftime("%Y-%m-%d %H:%M:%S")
    except (OSError, OverflowError, ValueError):
        return "Unknown"


def conversation_to_markdown(conv: dict) -> str:
    title = conv.get("title") or "Untitled Conversation"
    conv_id = conv.get("conversation_id") or conv.get("id") or ""
    create_time = conv.get("create_time")
    mapping = conv.get("mapping") or {}

    date_str = format_timestamp(create_time)

    # Resolve the thread
    current_node_id = conv.get("current_node")
    if not current_node_id:
        current_node_id = find_leaf_node(mapping)

    thread = []
    if current_node_id and mapping:
        thread = build_linear_thread(mapping, current_node_id)

    lines = [
        f"# {title}",
        "",
        f"**Date:** {date_str}",
        f"**Conversation ID:** {conv_id}",
        "",
        "---",
        "",
    ]

    if not thread:
        lines.append("_No messages found._")
    else:
        for i, msg in enumerate(thread):
            heading = "## You" if msg["role"] == "user" else "## ChatGPT"
            lines.append(heading)
            lines.append("")
            lines.append(msg["text"])
            if i < len(thread) - 1:
                lines.append("")

    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Filename helpers
# ---------------------------------------------------------------------------

def safe_filename(title: str) -> str:
    """Strip unsafe characters, replace spaces with hyphens, truncate to 60 chars."""
    # Keep alphanumeric, spaces, hyphens
    cleaned = re.sub(r"[^\w\s-]", "", title, flags=re.UNICODE)
    cleaned = re.sub(r"\s+", "-", cleaned.strip())
    cleaned = re.sub(r"-{2,}", "-", cleaned)
    return cleaned[:60].strip("-") or "Untitled"


def make_conversation_filename(index: int, title: str) -> str:
    return f"{index:03d}_{safe_filename(title)}.md"


# ---------------------------------------------------------------------------
# README builder
# ---------------------------------------------------------------------------

def build_readme(conversations: list[dict], export_date: str, source_filename: str) -> str:
    total = len(conversations)

    lines = [
        "# ChatGPT Export — Converted",
        "",
        f"**Source file:** {source_filename}",
        f"**Converted on:** {export_date}",
        f"**Total conversations:** {total}",
        "",
        "---",
        "",
        "## Conversations",
        "",
        "| # | Title | Date |",
        "|---|-------|------|",
    ]

    for i, conv in enumerate(conversations, start=1):
        title = conv.get("title") or "Untitled Conversation"
        create_time = conv.get("create_time")
        date_str = format_timestamp(create_time)
        filename = make_conversation_filename(i, title)
        escaped_title = title.replace("|", "\\|")
        lines.append(f"| {i} | [{escaped_title}](conversations/{filename}) | {date_str} |")

    lines.append("")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Input loading
# ---------------------------------------------------------------------------

def load_conversations(input_path: str) -> tuple[list[dict], str]:
    """
    Load conversations.json from a ZIP file or an extracted directory.
    Returns (conversations_list, source_filename).
    """
    if os.path.isdir(input_path):
        json_path = os.path.join(input_path, "conversations.json")
        if not os.path.exists(json_path):
            print(f"Error: conversations.json not found in directory: {input_path}", file=sys.stderr)
            sys.exit(1)
        with open(json_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        source_filename = os.path.basename(input_path)
    else:
        if not os.path.exists(input_path):
            print(f"Error: Input file not found: {input_path}", file=sys.stderr)
            sys.exit(1)
        if not zipfile.is_zipfile(input_path):
            print(f"Error: Not a valid ZIP file: {input_path}", file=sys.stderr)
            sys.exit(1)
        with zipfile.ZipFile(input_path, "r") as zf:
            names = zf.namelist()
            # Find conversations.json at any level
            candidates = [n for n in names if os.path.basename(n) == "conversations.json"]
            if not candidates:
                print("Error: conversations.json not found in the ZIP archive.", file=sys.stderr)
                print(f"  Contents: {names[:20]}", file=sys.stderr)
                sys.exit(1)
            # Prefer top-level
            candidates.sort(key=lambda n: n.count("/"))
            json_name = candidates[0]
            with zf.open(json_name) as f:
                data = json.load(f)
        source_filename = os.path.basename(input_path)

    if not isinstance(data, list):
        print("Error: conversations.json is not a JSON array.", file=sys.stderr)
        sys.exit(1)

    return data, source_filename


# ---------------------------------------------------------------------------
# Filtering
# ---------------------------------------------------------------------------

def apply_filters(
    conversations: list[dict],
    filter_keyword: str | None,
    after_date: datetime | None,
    before_date: datetime | None,
) -> list[dict]:
    total = len(conversations)
    result = []

    for conv in conversations:
        title = conv.get("title") or ""
        create_time = conv.get("create_time")

        if filter_keyword and filter_keyword.lower() not in title.lower():
            continue

        if after_date is not None or before_date is not None:
            if create_time is None:
                # No timestamp — exclude when date filters are active
                continue
            try:
                conv_dt = datetime.fromtimestamp(create_time, tz=timezone.utc).replace(
                    hour=0, minute=0, second=0, microsecond=0
                )
            except (OSError, OverflowError, ValueError):
                continue
            if after_date is not None and conv_dt < after_date:
                continue
            if before_date is not None and conv_dt >= before_date:
                continue

        result.append(conv)

    matched = len(result)
    if matched != total:
        print(f"Filtered: {matched} of {total} conversations matched.")

    return result


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def parse_date(value: str, flag: str) -> datetime:
    try:
        dt = datetime.strptime(value, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        print(f"Error: {flag} must be in YYYY-MM-DD format, got: {value!r}", file=sys.stderr)
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(
        prog="convert-export.py",
        description=(
            "Convert an OpenAI ChatGPT data export ZIP to a Markdown ZIP.\n"
            "Download your export from ChatGPT → Settings → Data Controls → Export Data."
        ),
    )
    parser.add_argument(
        "export_zip",
        metavar="export.zip",
        help="Path to the OpenAI data export ZIP (or extracted folder)",
    )
    parser.add_argument(
        "--filter",
        metavar="KEYWORD",
        help="Only include conversations whose title contains KEYWORD (case-insensitive)",
    )
    parser.add_argument(
        "--after",
        metavar="YYYY-MM-DD",
        help="Only include conversations created on/after this date",
    )
    parser.add_argument(
        "--before",
        metavar="YYYY-MM-DD",
        help="Only include conversations created before this date",
    )
    parser.add_argument(
        "--out",
        metavar="OUTPUT.zip",
        help="Output filename (default: chatgpt-converted-YYYY-MM-DD.zip)",
    )

    args = parser.parse_args()

    # Parse date filters
    after_date = parse_date(args.after, "--after") if args.after else None
    before_date = parse_date(args.before, "--before") if args.before else None

    # Default output name
    export_date = datetime.now(tz=timezone.utc).strftime("%Y-%m-%d")
    output_path = args.out or f"chatgpt-converted-{export_date}.zip"

    # Load conversations
    print(f"Loading conversations from: {args.export_zip}")
    conversations, source_filename = load_conversations(args.export_zip)
    print(f"Found {len(conversations)} conversations.")

    # Apply filters
    conversations = apply_filters(conversations, args.filter, after_date, before_date)

    if not conversations:
        filters_used = []
        if args.filter:
            filters_used.append(f"--filter {args.filter!r}")
        if args.after:
            filters_used.append(f"--after {args.after}")
        if args.before:
            filters_used.append(f"--before {args.before}")
        filter_desc = ", ".join(filters_used) if filters_used else "the applied filters"
        print(f"0 conversations matched {filter_desc}. Nothing to write.")
        sys.exit(0)

    # Build ZIP in memory
    print(f"Converting {len(conversations)} conversations...")
    zip_buffer = io.BytesIO()

    with zipfile.ZipFile(zip_buffer, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        # README
        readme_content = build_readme(conversations, export_date, source_filename)
        zf.writestr("README.md", readme_content.encode("utf-8"))

        # Individual conversations
        for i, conv in enumerate(conversations, start=1):
            title = conv.get("title") or "Untitled Conversation"
            filename = make_conversation_filename(i, title)
            md_content = conversation_to_markdown(conv)
            zf.writestr(f"conversations/{filename}", md_content.encode("utf-8"))

    # Write output file
    zip_data = zip_buffer.getvalue()
    with open(output_path, "wb") as f:
        f.write(zip_data)

    size_kb = len(zip_data) / 1024
    print(f"\n{len(conversations)} conversations written to {output_path} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
