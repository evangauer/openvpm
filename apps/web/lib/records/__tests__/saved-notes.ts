/** Notes as people type them. The chart, the editor and search keep every sign. */
export const TYPED_NOTES = [
  "PCV <normal, WBC >normal",
  "T4 <LOD [confirm], TSH >0.5",
  "Weight <a year ago, BCS >5",
  "Na <low> and K <high>, recheck in <time>",
  "CRT <2s, RR <b/w 20 and 30, HR >160",
  "Protein <tr>, <s> murmur, T4 </= 0.8 -> recheck",
  "Blood type <B>, murmur <I> of <VI>, <!> bites",
  "<!!! BITES !!!> R&D diet, trim&microchip; from <owner@example.com>",
];

/** Notes saved as HTML, by our editor or by another system, and what they say. */
export const SAVED_NOTES: ReadonlyArray<readonly [saved: string, says: string]> = [
  ['<p class="mb-2">ALT &gt;100 &amp; BUN &lt;30</p><p>Eating</p>', "ALT >100 & BUN <30 Eating"],
  ['<h2 class="mb-2">Plan</h2><ol start="3"><li>Rest</li></ol>', "Plan Rest"],
  [
    '<a target="_blank" rel="noopener" href="https://example.com/?a=1&b=>2">Handout</a>',
    "Handout",
  ],
  [
    '<mark data-color="#fde68a" style="background-color: #fde68a; color: inherit">Murmur</mark>',
    "Murmur",
  ],
  ["<P STYLE='margin: 0'>BAR<BR /></P><font size=2 face=Arial>Alert</font>", "BAR Alert"],
  ["<p>BUN <30, PCV <normal, WBC >normal</p>", "BUN <30, PCV <normal, WBC >normal"],
  // The editor would join these cells and lines, and drop the title.
  [
    '<table border=1><caption>Labs</caption><tr><td nowrap>T4</td><td>2.1</td></tr><tr><td>PCV</td><td title="a > b">45</td></tr></table>',
    "Labs T4 2.1 PCV 45",
  ],
  ["<dl><dt>T4</dt><dt>TSH</dt></dl><center>HR</center><center>120</center>", "T4 TSH HR 120"],
  ["<b>T4</b>\n<b>2.1</b>\r\n  <i>PCV</i>", "T4 2.1 PCV"],
  ["<html><head><title>Exam</title></head><body bgcolor=white>BAR</body></html>", "Exam BAR"],
  // Comments, styles and scripts can hold anything.
  ["<p>BAR</p><!--<p>Template: normal</p>--><p>Grade 3 murmur</p>", "BAR Grade 3 murmur"],
  ["<!--><p>One</p><!-- a -> b -- c --!><p>Two</p><!----><p>Three</p>", "One Two Three"],
  ["<p>One</p><!-- never closed > <p>Two</p>", "One <!-- never closed > Two"],
  ["<style>p > b { color: red }</style><script>if (a < b) x('</p>')</script>BAR", "BAR"],
  // Word, Outlook and web apps.
  [
    `<!--[if gte mso 9]><xml><w:View>Normal</w:View></xml><![endif]--><p class=MsoNormal style='font-family:"Arial",sans-serif'><![if !supportLists]>1.<![endif]> Rest<o:p></o:p></p>`,
    "1. Rest",
  ],
  [
    '<?xml:namespace prefix = o ns = "urn:schemas-microsoft-com:office:office" /><P>Seen <st1:date w:st="on">1/2/2026</st1:date></P>',
    "Seen 1/2/2026",
  ],
  [
    '<p class="MsoListParagraph"><!--[if !supportLists]-->·&nbsp;<!--[endif]-->Carprofen</p><p><!--[if !supportLists]-->·&nbsp;<!--[endif]-->Rest</p>',
    "· Carprofen · Rest",
  ],
  [
    "<!--[if !mso]><!--><p>One</p><!--<![endif]--><!--[if !IE]> --><p>Two</p><!-- <![endif]--><p>Three</p>",
    "One Two Three",
  ],
  [
    '<p><!--[if !vml]--><img src="cid:1" alt="A close-up of a logo\n\nDescription automatically generated" v:shapes="Picture_1"><!--[endif]-->HR 120</p>',
    "HR 120",
  ],
  [
    "<google-sheets-html-origin><table x:str border=0><tr><td>T4</td><td x:num>2.1</td></tr></table></google-sheets-html-origin>",
    "T4 2.1",
  ],
  [
    '<p hidden>BAR</p><ol reversed><li data-v-1a2b>Rest</li></ol><font size="2"face="Arial">Ice</font><span style="color:red"">HR</span><a download href="/a.pdf">Labs</a>',
    "BAR Rest Ice HR Labs",
  ],
];

/** Notes that were cut off or oddly written. A bit of code may show, but no word is missing. */
export const DAMAGED_NOTES: ReadonlyArray<readonly [saved: string, says: string]> = [
  // Cut off inside a tag, a comment or a style. Our import then adds the next column.
  [
    '<p>Carprofen BID.</p><p class="x" style="margin-bot\n\n<p>Allergic to penicillin.</p><p class="x">Recheck.</p>',
    'Carprofen BID. <p class="x" style="margin-bot Allergic to penicillin. Recheck.',
  ],
  [
    '<p>Carprofen BID.</p><p class=x style="margin\r\n\r\nAllergic to penicillin. Mass 2" x 3", BCS >5',
    'Carprofen BID. <p class=x style="margin Allergic to penicillin. Mass 2" x 3", BCS >5',
  ],
  [
    "<p>BAR</p><!--[if gte mso 9]><xml>Nor\n\nK 5.1 --> 4.2<!-- x --><p>Murmur</p>",
    "BAR <!--[if gte mso 9]> Nor K 5.1 --> 4.2 Murmur",
  ],
  ["<p>BAR</p><!-- draft\n\nK 5.1 --> 4.2", "BAR <!-- draft K 5.1 --> 4.2"],
  [
    "<p>BAR</p><style>p {mar\n\n<p>Murmur</p><style>p {}</style><p>Recheck</p>",
    "BAR p {mar Murmur Recheck",
  ],
  // Code right after the cut is still taken out, and the tag doesn't run on into the text.
  [
    '<p>BAR</p><p class="x" sty\n<!--StartFragment-->HR 120, ALT >100',
    'BAR <p class="x" sty HR 120, ALT >100',
  ],
  [
    "<p class=MsoListParagraph style='margin:0'<![if !supportLists]>·<![endif]>Recheck ALT if >100<o:p></o:p></p>",
    "<p class=MsoListParagraph style='margin:0' · Recheck ALT if >100",
  ],
  // A quote is missing, or was escaped twice.
  ['<p class="mb-2>Grade 3 murmur, BCS >5</p><p class="mb-2"></p>', "Grade 3 murmur, BCS >5"],
  ['<p class=\\"mb-2\\">HR 120</p><span style=color: red>BAR</span>', "HR 120 BAR"],
  // Old HTML without end tags.
  ["<DIV>Exam<BR>HR 120<br / ><FONT SIZE=2>Normal<P>BAR", "Exam HR 120 Normal BAR"],
  ["<TABLE BORDER><TR><TD>T4</TD><TD NOWRAP>2.1</TD></TR></TABLE>", "T4 2.1"],
];
