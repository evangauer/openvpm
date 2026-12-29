"use client";

import { useEffect, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Highlight from "@tiptap/extension-highlight";
import { Bold, Italic, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { soapSectionHtml } from "@/lib/records/soap-content";
import { cn } from "@/lib/utils";

/** A color by name, or as #hex, rgb() or hsl(). */
const COLOR_RE = /^(?:[a-z]{3,20}|#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([0-9a-z.,%/ ]+\))$/i;

/**
 * Highlights keep the color they were saved with. The extension takes any text
 * for one and writes it into the page's style, where it could do more than
 * color: cover the screen, for example.
 */
const ColorHighlight = Highlight.extend({
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (element) => {
          const color =
            element.getAttribute("data-color") || element.style.backgroundColor;
          return COLOR_RE.test(color) ? color : null;
        },
        renderHTML: ({ color }) =>
          color
            ? {
                "data-color": color,
                style: `background-color: ${color}; color: inherit`,
              }
            : {},
      },
    };
  },
});

interface SoapNoteEditorProps {
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  className?: string;
  editable?: boolean;
  ariaLabel?: string;
}

export function SoapNoteEditor({
  value,
  onChange,
  placeholder = "Enter text here...",
  className,
  editable = true,
  ariaLabel = "SOAP note section",
}: SoapNoteEditorProps) {
  const [isEmpty, setIsEmpty] = useState(!value);
  const editor = useEditor({
    immediatelyRender: false,
    editable,
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        bulletList: { HTMLAttributes: { class: "list-disc list-inside" } },
        orderedList: { HTMLAttributes: { class: "list-decimal list-inside" } },
        paragraph: { HTMLAttributes: { class: "mb-2" } },
        code: {
          HTMLAttributes: { class: "bg-muted px-1 rounded text-xs font-mono" },
        },
        codeBlock: {
          HTMLAttributes: {
            class:
              "bg-muted p-2 rounded text-xs font-mono overflow-x-auto mb-2",
          },
        },
        // The chart shows a note without links. Here a saved link would open
        // on a click, and keep any styling it was saved with.
        link: false,
      }),
      ColorHighlight,
    ],
    content: soapSectionHtml(value),
    onUpdate: ({ editor }) => {
      setIsEmpty(editor.isEmpty);
      onChange(editor.isEmpty ? "" : editor.getHTML());
    },
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-label": ariaLabel,
        "aria-multiline": "true",
        class: cn(
          "prose prose-sm max-w-none focus:outline-none p-3 min-h-32",
          "text-foreground placeholder-muted-foreground",
          className,
        ),
      },
    },
  });

  useEffect(() => {
    // Locking/unlocking is not an edit. Emitting an update here can clear a
    // save error or mark an untouched recovered draft as locally changed.
    editor?.setEditable(editable, false);
  }, [editor, editable]);

  useEffect(() => {
    if (!editor) return;
    const currentValue = editor.isEmpty ? "" : editor.getHTML();
    if (currentValue === (value || "")) return;
    editor.commands.setContent(soapSectionHtml(value), { emitUpdate: false });
    setIsEmpty(editor.isEmpty);
  }, [editor, value]);

  if (!editor) return null;

  const toggleBold = () => editor.chain().focus().toggleBold().run();
  const toggleItalic = () => editor.chain().focus().toggleItalic().run();
  const toggleUnderline = () => editor.chain().focus().toggleUnderline().run();
  const clearFormatting = () => editor.chain().focus().clearNodes().run();

  return (
    <div className="rounded-lg border border-border bg-background overflow-hidden">
      {/* Toolbar */}
      <fieldset
        disabled={!editable}
        className="flex items-center gap-1 p-2 border-b border-border bg-muted/50 flex-wrap"
      >
        <div className="flex gap-1">
          <Button
            type="button"
            size="sm"
            variant={editor.isActive("bold") ? "default" : "outline"}
            onClick={toggleBold}
            title="Bold (Ctrl+B)"
            className="h-8 w-8 p-0"
          >
            <Bold className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant={editor.isActive("italic") ? "default" : "outline"}
            onClick={toggleItalic}
            title="Italic (Ctrl+I)"
            className="h-8 w-8 p-0"
          >
            <Italic className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant={editor.isActive("underline") ? "default" : "outline"}
            onClick={toggleUnderline}
            title="Underline (Ctrl+U)"
            className="h-8 w-8 p-0"
          >
            <u className="text-sm font-bold">U</u>
          </Button>
        </div>

        <div className="w-px h-6 bg-border mx-1" />

        <div className="flex gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => editor.chain().focus().toggleBulletList().run()}
            title="Bullet List"
            className="h-8 px-2 text-xs"
          >
            • List
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => editor.chain().focus().toggleOrderedList().run()}
            title="Ordered List"
            className="h-8 px-2 text-xs"
          >
            1. List
          </Button>
        </div>

        <div className="w-px h-6 bg-border mx-1" />

        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={clearFormatting}
          title="Clear Formatting"
          className="h-8 w-8 p-0"
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </fieldset>

      {/* Editor */}
      <div className="relative">
        <EditorContent editor={editor} />
        {isEmpty && (
          <div className="pointer-events-none absolute left-3 top-3 text-sm text-muted-foreground">
            {placeholder}
          </div>
        )}
      </div>
    </div>
  );
}
