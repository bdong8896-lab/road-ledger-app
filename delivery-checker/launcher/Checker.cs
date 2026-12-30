// 도로대장_납품검수.exe — 납품 검수 프로그램의 실행 창(제어판).
// 하는 일: 같은 폴더의 프로그램\runtime\node.exe 로 검수 서버(delivery-checker\server.js)를 창 없이 띄우고,
//          상태를 보여 주는 작은 창과 [검수 화면 열기] 버튼을 제공한다. 창을 닫으면 서버도 함께 끝난다.
//          (검은 콘솔 창과 .bat 없이 프로그램처럼 실행되게 하려는 것 — 검수 화면 자체는 기존처럼 브라우저에서 열린다)
// 빌드: delivery-checker\build-portable.js 가 csc.exe 로 컴파일한다(C# 5 / .NET Framework 4 — Windows 10·11 에 기본 포함).
//   /win32icon:assets\checker.ico /resource:assets\checker-256.png,logo.png
// 개발자용 시험: 도로대장_납품검수.exe --shot 저장할.png  → 서버가 뜬 뒤 창을 PNG 로 저장하고 스스로 종료한다.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("도로대장 납품 검수")]
[assembly: AssemblyDescription("도로대장 납품 폴더·ZIP을 서버에 올리기 전에 검사하는 프로그램")]
[assembly: AssemblyProduct("도로대장 납품 검수 (Road Ledger Delivery Checker)")]
[assembly: AssemblyCompany("__LEGAL_OWNER__")]
[assembly: AssemblyCopyright("__COPYRIGHT_NOTICE__")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]
// 배포본 추적용 숨은 식별자(워터마크) — build-portable.js가 빌드마다 값을 채워 넣는다. 탐색기 "속성"
// 일반 탭에는 안 보이고(파일 설명/회사/저작권만 거기 표시됨), .NET 어셈블리 메타데이터를 직접 읽어야 보인다.
[assembly: AssemblyMetadata("BuildId", "__BUILD_ID__")]

// 이 창(exe)이 어떤 이유로든 끝나면(작업 관리자로 종료, 오류 등) 띄워 둔 검수 서버(node.exe)도 함께 끝나게 묶어 두는 장치.
// Windows 작업 개체(Job Object)의 "핸들이 닫히면 소속 프로세스를 모두 종료" 옵션을 쓴다. 실패해도(구형 환경 등) 프로그램은 그대로 동작한다.
static class JobGuard
{
    [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinWs, MaxWs;
        public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT
    {
        public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static IntPtr job = IntPtr.Zero;

    public static void Add(Process p)
    {
        try
        {
            if (job == IntPtr.Zero)
            {
                job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return;
                EXTENDED_LIMIT info = new EXTENDED_LIMIT();
                info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                int size = Marshal.SizeOf(typeof(EXTENDED_LIMIT));
                IntPtr mem = Marshal.AllocHGlobal(size);
                try
                {
                    Marshal.StructureToPtr(info, mem, false);
                    if (!SetInformationJobObject(job, 9, mem, (uint)size)) { job = IntPtr.Zero; return; } // 9 = ExtendedLimitInformation
                }
                finally { Marshal.FreeHGlobal(mem); }
            }
            AssignProcessToJobObject(job, p.Handle);
        }
        catch (Exception) { }
    }
}

static class Program
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static int Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch (Exception) { }
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string shot = null;
        for (int i = 0; i < args.Length - 1; i++) if (args[i] == "--shot") shot = args[i + 1];

        // 폴더마다 하나만 실행(경로를 해시한 이름의 뮤텍스)
        string id;
        using (SHA1 sha = SHA1.Create())
            id = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(dir.ToLowerInvariant()))).Replace("-", "");
        bool created;
        using (Mutex mutex = new Mutex(true, "Local\\RoadLedgerChecker-" + id, out created))
        {
            if (!created)
            {
                MessageBox.Show("도로대장 납품 검수가 이미 실행 중입니다.\n작업 표시줄에서 열려 있는 창을 확인하세요.",
                    "도로대장 납품 검수", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 0;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm(dir, shot));
            return 0;
        }
    }
}

// 둥근 모서리를 안티앨리어싱으로 그리는 도우미
static class Gfx
{
    public static System.Drawing.Drawing2D.GraphicsPath Round(Rectangle r, int d)
    {
        System.Drawing.Drawing2D.GraphicsPath p = new System.Drawing.Drawing2D.GraphicsPath();
        d = Math.Max(2, Math.Min(d, Math.Min(r.Width, r.Height)));
        p.AddArc(r.X, r.Y, d, d, 180, 90); p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }
    public static Color Blend(Color a, Color b, double t)
    {
        return Color.FromArgb((int)(a.R + (b.R - a.R) * t), (int)(a.G + (b.G - a.G) * t), (int)(a.B + (b.B - a.B) * t));
    }
}

// 둥근 버튼 — 기본 버튼(채움), 보조 버튼(흰 바탕 + 가는 테두리), 글자 버튼(Ghost: 마우스를 올릴 때만 면이 생김)
class RoundButton : Control
{
    public Color Back = Color.White, Hover = Color.White, Fore = Color.Black, Border = Color.Empty;
    public bool Ghost;
    public int Radius = 8;
    public static Color OffBack = Color.FromArgb(233, 236, 241), OffFore = Color.FromArgb(118, 128, 148), Ring = Color.FromArgb(32, 108, 176);
    bool hot, down;

    public RoundButton()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw | ControlStyles.Selectable | ControlStyles.StandardClick, true);
        Cursor = Cursors.Hand; TabStop = true;
    }
    protected override void OnMouseEnter(EventArgs e) { hot = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { hot = false; down = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnMouseDown(MouseEventArgs e) { if (e.Button == MouseButtons.Left) { down = true; Invalidate(); } base.OnMouseDown(e); }
    protected override void OnMouseUp(MouseEventArgs e) { down = false; Invalidate(); base.OnMouseUp(e); }
    protected override void OnEnabledChanged(EventArgs e) { Cursor = Enabled ? Cursors.Hand : Cursors.Default; Invalidate(); base.OnEnabledChanged(e); }
    protected override void OnGotFocus(EventArgs e) { Invalidate(); base.OnGotFocus(e); }
    protected override void OnLostFocus(EventArgs e) { Invalidate(); base.OnLostFocus(e); }
    protected override void OnTextChanged(EventArgs e) { Invalidate(); base.OnTextChanged(e); }
    protected override void OnKeyDown(KeyEventArgs e)
    {
        if (Enabled && (e.KeyCode == Keys.Enter || e.KeyCode == Keys.Space)) { OnClick(EventArgs.Empty); e.Handled = true; }
        base.OnKeyDown(e);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        Color pbg = Parent != null ? Parent.BackColor : SystemColors.Control;
        g.Clear(pbg);
        Color fill, fore = Fore;
        if (!Enabled) { fill = Ghost ? pbg : OffBack; fore = OffFore; }
        else if (down) fill = ControlPaint.Dark(Hover, 0.08f);
        else if (hot) fill = Hover;
        else fill = Ghost ? pbg : Back;
        Rectangle r = new Rectangle(0, 0, Width - 1, Height - 1);
        using (System.Drawing.Drawing2D.GraphicsPath p = Gfx.Round(r, Radius * 2))
        {
            using (Brush b = new SolidBrush(fill)) g.FillPath(b, p);
            if (Border != Color.Empty && !Ghost) using (Pen pen = new Pen(Enabled ? (hot ? Gfx.Blend(Border, Color.FromArgb(32, 108, 176), 0.45) : Border) : Gfx.Blend(Border, Color.White, 0.4))) g.DrawPath(pen, p);
        }
        if (Focused && ShowFocusCues)
        {
            Rectangle fr = Rectangle.Inflate(r, -3, -3);
            using (System.Drawing.Drawing2D.GraphicsPath fp = Gfx.Round(fr, Math.Max(4, Radius * 2 - 6)))
            using (Pen pen = new Pen(Fore == Color.White ? Color.FromArgb(210, 255, 255, 255) : Ring, 1.5f)) g.DrawPath(pen, fp);
        }
        TextRenderer.DrawText(g, Text, Font, ClientRectangle, fore, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis);
    }
}

// 카드 — 둥근 흰 면 + 가는 테두리
class Card : Panel
{
    public Card()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        BackColor = Color.White;
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.Clear(Parent != null ? Parent.BackColor : SystemColors.Control);
        using (System.Drawing.Drawing2D.GraphicsPath p = Gfx.Round(new Rectangle(0, 0, Width - 1, Height - 1), 20))
        {
            using (Brush b = new SolidBrush(Color.White)) g.FillPath(b, p);
            using (Pen pen = new Pen(Color.FromArgb(214, 222, 234))) g.DrawPath(pen, p);
        }
    }
}

// 머리글 아래 도로 띠 — 짙은 남색 포장면에 노란 점선 중앙선. 이 프로그램이 도로대장을 다룬다는 것을 보여 주는 작은 표식(이 창에서만 쓴다).
class RoadStrip : Control
{
    public RoadStrip() { SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true); }
    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.Clear(Color.FromArgb(18, 38, 74));
        using (Pen p = new Pen(Color.FromArgb(245, 180, 50), 2f))
        {
            p.DashPattern = new float[] { 6f, 4f };
            g.DrawLine(p, 14, Height / 2f, Width, Height / 2f);
        }
    }
}

// 상태 표시 — 로고의 초록 체크 도장과 같은 모양의 원 + 같은 색의 옅은 테두리 원. 실행 중 = 초록 체크, 시작 중 = 노랑 점 셋, 멈춤 = 빨강 느낌표.
// 글자(●)로 그리면 글줄과 높이가 어긋나고 글꼴에 따라 모양이 달라져서 직접 그린다.
class StatusMark : Control
{
    public string State = "starting";
    public int Phase;   // 시작 중일 때 점 셋이 차례로 켜지는 위치(진행 중임을 보여 주는 표시)
    static readonly Color Green = Color.FromArgb(30, 168, 96), Amber = Color.FromArgb(230, 160, 0), Red = Color.FromArgb(205, 66, 60);

    public StatusMark()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        Size = new Size(40, 40); BackColor = Color.White;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.Clear(BackColor);
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        Color c = State == "running" ? Green : (State == "stopped" ? Red : Amber);
        using (Brush b = new SolidBrush(Gfx.Blend(c, Color.White, 0.84))) g.FillEllipse(b, 0.5f, 0.5f, Width - 2, Height - 2);
        g.TranslateTransform((Width - 28) / 2f, (Height - 28) / 2f);
        using (Brush b = new SolidBrush(c)) g.FillEllipse(b, 0.5f, 0.5f, 26, 26);
        using (Pen p = new Pen(Color.White, 2.6f))
        {
            p.StartCap = System.Drawing.Drawing2D.LineCap.Round; p.EndCap = System.Drawing.Drawing2D.LineCap.Round; p.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;
            if (State == "running") g.DrawLines(p, new PointF[] { new PointF(8f, 14.5f), new PointF(12.5f, 19f), new PointF(20f, 10f) });
            else if (State == "stopped")
            {
                g.DrawLine(p, 14f, 7.5f, 14f, 15.5f);
                g.FillEllipse(Brushes.White, 12.5f, 18.2f, 3.2f, 3.2f);
            }
            else
            {
                float[] xs = new float[] { 8.2f, 14f, 19.8f };
                for (int i = 0; i < 3; i++)
                    using (Brush b = new SolidBrush(i == Phase ? Color.White : Color.FromArgb(120, 255, 255, 255))) g.FillEllipse(b, xs[i] - 1.9f, 12.1f, 3.8f, 3.8f);
            }
        }
    }
}

class MainForm : Form
{
    const string AppTitle = "도로대장 납품 검수";

    readonly string baseDir;       // exe 가 있는 폴더
    readonly string appDir;        // 프로그램 폴더(node, 서버 코드)
    readonly string shotPath;      // 시험용: 창을 저장할 PNG 경로(없으면 일반 실행)
    Process server;
    bool stopping;                 // 우리가 끄는 중(예상된 종료)
    bool closeConfirmed;
    string url;                    // http://127.0.0.1:포트/
    bool openedOnce;
    readonly List<string> recent = new List<string>();

    // 화면
    StatusMark mark;
    Label stText, stDetail;
    RoundButton btnOpen, btnHelp, btnRestart, btnExit, btnCopy;
    Label addrText;                // 접속 주소(상태 카드 아래 줄)
    System.Windows.Forms.Timer copyTimer, busyTimer;
    ToolTip tips = new ToolTip();
    RichTextBox logBox;            // 줄이 넘칠 때만 스크롤바가 나온다(TextBox 는 항상 보임)
    System.Windows.Forms.Timer shotTimer;

    // 색: 파랑은 로고에서 뽑은 하나(CBlue)만 쓰고, 눈에 띄는 색은 상태 표시(초록/노랑/빨강)와 기본 버튼뿐이다.
    // 도로 띠의 남색·노란색은 머리글 아래 띠(RoadStrip)에만 쓴다.
    static readonly Color CLine = Color.FromArgb(214, 222, 234);
    static readonly Color CBg = Color.FromArgb(243, 245, 249);
    static readonly Color CText = Color.FromArgb(28, 40, 60);
    static readonly Color CMuted = Color.FromArgb(82, 96, 120);
    static readonly Color CBlue = Color.FromArgb(30, 100, 168);
    static readonly Color CBlueH = Color.FromArgb(22, 80, 138);
    static readonly Color CGray = Color.FromArgb(226, 231, 238);
    static readonly Color CGrayH = Color.FromArgb(222, 228, 237);

    public MainForm(string baseDir, string shotPath)
    {
        this.baseDir = baseDir;
        this.appDir = Path.Combine(baseDir, "프로그램");
        this.shotPath = shotPath;
        BuildUi();
        Shown += delegate { StartServer(); };
        FormClosing += OnFormClosing;
    }

    // ------------------------------------------------------------------ 화면
    RoundButton NewButton(Control parent, string text, int x, int y, int w, int h, Color back, Color hover, Color fore, Font font, Color border, bool ghost)
    {
        RoundButton b = new RoundButton();
        b.Text = text; b.Location = new Point(x, y); b.Size = new Size(w, h);
        b.Back = back; b.Hover = hover; b.Fore = fore; b.Font = font; b.Border = border; b.Ghost = ghost;
        parent.Controls.Add(b);
        return b;
    }

    static void SetEnabled(RoundButton b, bool on) { b.Enabled = on; }

    void BuildUi()
    {
        Text = AppTitle; StartPosition = FormStartPosition.CenterScreen; FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false; ClientSize = new Size(520, 512); BackColor = CBg;
        Font = new Font("맑은 고딕", 9.5f);
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch (Exception) { }

        // 머리글 — 흰 면에 로고와 제목, 아래에 도로 띠(짙은 남색 + 노란 점선 중앙선) 하나
        Panel head = new Panel(); head.Location = new Point(0, 0); head.Size = new Size(520, 88); head.BackColor = Color.White; Controls.Add(head);
        PictureBox logo = new PictureBox(); logo.Location = new Point(20, 16); logo.Size = new Size(56, 56); logo.SizeMode = PictureBoxSizeMode.Zoom; logo.BackColor = Color.White;
        try
        {
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("logo.png")) { if (s != null) logo.Image = Image.FromStream(s); }
        }
        catch (Exception) { }
        head.Controls.Add(logo);
        Label t1 = new Label(); t1.Text = AppTitle; t1.Location = new Point(90, 17); t1.AutoSize = true; t1.ForeColor = CText; t1.BackColor = Color.White;
        t1.Font = new Font("맑은 고딕", 16f, FontStyle.Bold); head.Controls.Add(t1);
        Label t2 = new Label(); t2.Text = "서버에 올리기 전에 납품 폴더·ZIP을 미리 검사합니다"; t2.Location = new Point(92, 50); t2.AutoSize = true;
        t2.ForeColor = CMuted; t2.BackColor = Color.White; head.Controls.Add(t2);
        RoadStrip strip = new RoadStrip(); strip.Location = new Point(0, 88); strip.Size = new Size(520, 6); Controls.Add(strip);

        // 상태 카드 — 위: 상태(표시 + 한 줄 설명), 아래: 접속 주소와 복사
        Card card = new Card(); card.Location = new Point(20, 110); card.Size = new Size(480, 132); Controls.Add(card);
        mark = new StatusMark(); mark.Location = new Point(20, 16); card.Controls.Add(mark);
        stText = new Label(); stText.Location = new Point(76, 18); stText.Size = new Size(386, 26); stText.Font = new Font("맑은 고딕", 12f, FontStyle.Bold);
        stText.ForeColor = CText; stText.BackColor = Color.White; card.Controls.Add(stText);
        stDetail = new Label(); stDetail.Location = new Point(76, 46); stDetail.Size = new Size(386, 36); stDetail.ForeColor = CMuted; stDetail.BackColor = Color.White; card.Controls.Add(stDetail);
        Panel div = new Panel(); div.Location = new Point(20, 90); div.Size = new Size(440, 1); div.BackColor = Color.FromArgb(232, 237, 244); card.Controls.Add(div);
        Label lblAddr = new Label(); lblAddr.Text = "주소"; lblAddr.Location = new Point(20, 102); lblAddr.AutoSize = true; lblAddr.ForeColor = CMuted; lblAddr.BackColor = Color.White; card.Controls.Add(lblAddr);
        addrText = new Label(); addrText.Location = new Point(62, 100); addrText.Size = new Size(320, 22); addrText.ForeColor = CText; addrText.BackColor = Color.White;
        addrText.Font = new Font("Consolas", 10.5f); addrText.TextAlign = ContentAlignment.MiddleLeft; card.Controls.Add(addrText);
        btnCopy = NewButton(card, "복사", 388, 98, 72, 26, CGray, CGrayH, CText, new Font("맑은 고딕", 9f), Color.Empty, true);
        btnCopy.Radius = 6; btnCopy.Height = 28;
        tips.SetToolTip(btnCopy, "검수 화면 주소를 복사합니다");
        btnCopy.Click += delegate { CopyAddress(); };

        // 버튼 — 채운 버튼은 [검수 화면 열기] 하나뿐, 나머지는 흰 바탕 + 가는 테두리
        btnOpen = NewButton(this, "검수 화면 열기", 20, 258, 480, 48, CBlue, CBlueH, Color.White, new Font("맑은 고딕", 12f, FontStyle.Bold), Color.Empty, false);
        btnHelp = NewButton(this, "사용 방법", 20, 318, 236, 38, Color.White, CBg, CText, Font, CLine, false);
        btnRestart = NewButton(this, "다시 시작", 264, 318, 236, 38, Color.White, CBg, CText, Font, CLine, false);
        btnOpen.Click += delegate { if (mark.State == "stopped") RestartServer(); else OpenBrowser(); };   // 멈췄을 때는 이 큰 버튼이 곧 "다시 시작"
        btnHelp.Click += delegate { OpenHelp(); };
        btnRestart.Click += delegate { RestartServer(); };
        tips.SetToolTip(btnRestart, "검수 프로그램을 껐다 다시 켭니다. 검수 중이면 중단됩니다.");
        tips.SetToolTip(btnHelp, "사용 방법 문서를 엽니다");
        busyTimer = new System.Windows.Forms.Timer(); busyTimer.Interval = 300;
        busyTimer.Tick += delegate { mark.Phase = (mark.Phase + 1) % 3; mark.Invalidate(); };

        // 진행 상황
        Label lblLog = new Label(); lblLog.Text = "진행 상황"; lblLog.Location = new Point(20, 374); lblLog.AutoSize = true; lblLog.ForeColor = CMuted; Controls.Add(lblLog);
        logBox = new RichTextBox(); logBox.Location = new Point(20, 396); logBox.Size = new Size(480, 66); logBox.ReadOnly = true; logBox.ScrollBars = RichTextBoxScrollBars.Vertical;
        logBox.DetectUrls = false; logBox.WordWrap = true; logBox.TabStop = false;
        logBox.BackColor = Color.White; logBox.ForeColor = CText; logBox.BorderStyle = BorderStyle.FixedSingle; logBox.Font = new Font("맑은 고딕", 9f); Controls.Add(logBox);

        // 바닥
        Label foot = new Label(); foot.Text = "이 PC에서만 열리며, 검사하는 파일은 PC 밖으로 나가지 않습니다."; foot.Location = new Point(20, 482); foot.AutoSize = true; foot.ForeColor = CMuted;
        foot.Font = new Font("맑은 고딕", 9f); Controls.Add(foot);
        btnExit = NewButton(this, "프로그램 종료", 384, 474, 116, 30, CGray, CGrayH, CText, new Font("맑은 고딕", 9f), Color.Empty, true);
        btnExit.Radius = 6;
        btnExit.Click += delegate { Close(); };

        ApplyState("starting", null);
    }

    void CopyAddress()
    {
        if (url == null) return;
        try { Clipboard.SetText(url); } catch (Exception) { return; }
        btnCopy.Text = "복사됨";
        if (copyTimer == null)
        {
            copyTimer = new System.Windows.Forms.Timer(); copyTimer.Interval = 1500;
            copyTimer.Tick += delegate { copyTimer.Stop(); btnCopy.Text = "복사"; };
        }
        copyTimer.Stop(); copyTimer.Start();
    }

    void ApplyState(string state, string detail)
    {
        switch (state)
        {
            case "starting":
                mark.State = "starting"; mark.Invalidate(); stText.Text = "검수 프로그램을 시작하는 중입니다";
                stDetail.Text = "잠시만 기다려 주세요."; addrText.Text = "-";
                btnOpen.Text = "시작하는 중…"; mark.Phase = 0;
                if (SystemInformation.UIEffectsEnabled) busyTimer.Start();
                SetEnabled(btnOpen, false); SetEnabled(btnRestart, false); SetEnabled(btnCopy, false); SetEnabled(btnHelp, true); SetEnabled(btnExit, true);
                break;
            case "running":
                mark.State = "running"; mark.Invalidate(); stText.Text = "검수 프로그램이 실행 중입니다";
                stDetail.Text = "브라우저에서 검수 화면이 열립니다."; addrText.Text = url;
                busyTimer.Stop(); btnOpen.Text = "검수 화면 열기";
                SetEnabled(btnOpen, true); SetEnabled(btnRestart, true); SetEnabled(btnCopy, true); SetEnabled(btnHelp, true); SetEnabled(btnExit, true);
                ActiveControl = btnOpen;
                break;
            default: // stopped
                mark.State = "stopped"; mark.Invalidate(); stText.Text = "검수 프로그램이 멈췄습니다";
                stDetail.Text = string.IsNullOrEmpty(detail) ? "‘다시 시작’을 눌러 보세요." : detail; addrText.Text = "-";
                busyTimer.Stop(); btnOpen.Text = "다시 시작";
                SetEnabled(btnOpen, true); SetEnabled(btnRestart, false); SetEnabled(btnCopy, false); SetEnabled(btnHelp, true); SetEnabled(btnExit, true);
                break;
        }
    }

    void AddLog(string line)
    {
        // 콘솔로 실행할 때를 위한 안내 줄(제목·주소·"창을 닫으면 종료")은 이 창에서는 필요 없고 오해만 부르므로 보이지 않는다
        if (string.IsNullOrWhiteSpace(line) || Regex.IsMatch(line, "^=+$") || Regex.IsMatch(line, @"^\s*(도로대장 납품 검수 프로그램|주소:|이 창을 닫으면)")) return;
        if (logBox.TextLength > 20000) { logBox.Select(0, logBox.TextLength - 12000); logBox.SelectedText = ""; }
        // 시각은 옅게, 내용은 본문 색으로
        logBox.SelectionStart = logBox.TextLength; logBox.SelectionLength = 0; logBox.SelectionColor = CMuted;
        logBox.AppendText(DateTime.Now.ToString("HH:mm") + "  ");
        logBox.SelectionStart = logBox.TextLength; logBox.SelectionLength = 0; logBox.SelectionColor = CText;
        logBox.AppendText(line.TrimEnd() + "\r\n");
        logBox.SelectionStart = logBox.TextLength; logBox.ScrollToCaret();
        recent.Add(line.Trim()); if (recent.Count > 6) recent.RemoveAt(0);
    }

    // ------------------------------------------------------------------ 서버
    string FindNode()
    {
        string own = Path.Combine(appDir, "runtime", "node.exe");
        if (File.Exists(own)) return own;
        return "node"; // 이 PC에 설치된 Node.js (개발 PC용)
    }

    void StartServer()
    {
        string script = Path.Combine(appDir, "delivery-checker", "server.js");
        if (!File.Exists(script))
        {
            ApplyState("stopped", "프로그램 파일이 없습니다. 압축을 끝까지 풀었는지 확인하세요.");
            AddLog("찾을 수 없음: " + script);
            return;
        }
        stopping = false; url = null; recent.Clear();
        ApplyState("starting", null);
        ProcessStartInfo psi = new ProcessStartInfo(FindNode(), "\"" + script + "\"");
        psi.UseShellExecute = false; psi.CreateNoWindow = true; psi.WorkingDirectory = appDir;
        psi.RedirectStandardOutput = true; psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = Encoding.UTF8; psi.StandardErrorEncoding = Encoding.UTF8;
        psi.EnvironmentVariables["CHECKER_NO_OPEN"] = "1";   // 브라우저는 이 창이 직접 연다
        try
        {
            server = Process.Start(psi);
            JobGuard.Add(server);
        }
        catch (Exception ex)
        {
            ApplyState("stopped", "시작하지 못했습니다: " + ex.Message);
            AddLog("시작 실패: " + ex.Message);
            return;
        }
        Process me = server;
        me.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Ui(delegate { OnServerLine(me, e.Data); }); };
        me.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Ui(delegate { AddLog(e.Data); }); };
        me.EnableRaisingEvents = true;
        me.Exited += delegate { Ui(delegate { OnServerExited(me); }); };
        me.BeginOutputReadLine(); me.BeginErrorReadLine();
    }

    void Ui(MethodInvoker a)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(a); } catch (Exception) { }
    }

    void OnServerLine(Process p, string line)
    {
        if (p != server) return;
        AddLog(line);
        Match m = Regex.Match(line, @"http://127\.0\.0\.1:(\d+)/");
        if (m.Success && url == null)
        {
            url = m.Value;
            AddLog("검수 프로그램이 시작되었습니다.");
            ApplyState("running", null);
            if (!openedOnce && shotPath == null) { openedOnce = true; OpenBrowser(); }
            if (shotPath != null) ScheduleShot();
        }
    }

    void OnServerExited(Process p)
    {
        if (p != server || stopping) return;
        string why = recent.Count > 0 ? string.Join("  ", recent.ToArray()) : "";
        if (why.Length > 160) why = why.Substring(0, 160) + "…";
        ApplyState("stopped", string.IsNullOrEmpty(why) ? "‘다시 시작’을 눌러 보세요." : why);
        AddLog("검수 서버가 끝났습니다.");
    }

    void StopServer()
    {
        stopping = true;
        Process p = server; server = null;
        if (p == null) return;
        try
        {
            if (!p.HasExited)
            {
                // 하위 프로세스까지 함께 끝낸다
                ProcessStartInfo k = new ProcessStartInfo("taskkill", "/PID " + p.Id + " /T /F");
                k.CreateNoWindow = true; k.UseShellExecute = false;
                using (Process kp = Process.Start(k)) { if (kp != null) kp.WaitForExit(3000); }
            }
        }
        catch (Exception) { }
        try { if (!p.HasExited) p.Kill(); } catch (Exception) { }
    }

    void RestartServer()
    {
        StopServer();
        logBox.Clear();
        StartServer();
    }

    void OpenBrowser()
    {
        if (url == null) return;
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
        catch (Exception ex) { MessageBox.Show("브라우저를 열지 못했습니다.\n주소를 직접 열어 주세요:\n" + url + "\n\n" + ex.Message, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning); }
    }

    void OpenHelp()
    {
        string f = Path.Combine(baseDir, "사용방법.txt");
        if (!File.Exists(f)) { MessageBox.Show("사용방법.txt 파일을 찾을 수 없습니다.", AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information); return; }
        try { Process.Start(new ProcessStartInfo(f) { UseShellExecute = true }); } catch (Exception) { }
    }

    // ------------------------------------------------------------------ 종료
    void OnFormClosing(object sender, FormClosingEventArgs e)
    {
        if (shotPath == null && !closeConfirmed && server != null && !stopping && e.CloseReason == CloseReason.UserClosing)
        {
            DialogResult r = MessageBox.Show("검수 프로그램을 종료할까요?\n검수 중이면 중단됩니다.", AppTitle, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (r != DialogResult.Yes) { e.Cancel = true; return; }
        }
        closeConfirmed = true;
        StopServer();
    }

    // ------------------------------------------------------------------ 시험용
    void ScheduleShot()
    {
        if (shotTimer != null) return;
        shotTimer = new System.Windows.Forms.Timer(); shotTimer.Interval = 1500;
        shotTimer.Tick += delegate
        {
            shotTimer.Stop();
            try
            {
                // 화면에서 직접 복사한다(DrawToBitmap 은 RichTextBox 안의 글자를 그리지 못한다)
                TopMost = true; Activate();
                Application.DoEvents(); Thread.Sleep(300);
                using (Bitmap bmp = new Bitmap(Width, Height))
                {
                    using (Graphics g = Graphics.FromImage(bmp)) g.CopyFromScreen(Left, Top, 0, 0, bmp.Size);
                    bmp.Save(shotPath, System.Drawing.Imaging.ImageFormat.Png);
                }
            }
            catch (Exception ex) { File.WriteAllText(shotPath + ".err.txt", ex.ToString()); }
            Close();
        };
        shotTimer.Start();
    }
}
