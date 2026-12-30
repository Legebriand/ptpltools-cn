param([string]$OutFile = "")
# Read the packet-XOR key tables out of the running PetitPlanet process.
# Prints one JSON line: {"pid":..,"base":"0x..","flag":n,"key1":"<base64>","key2":"<base64>"}
# (keys are 4096-byte arrays; see server/tools/dump-keys.py for the RVAs).

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PPKeyReader {
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
    [DllImport("kernel32")]
    static extern bool CloseHandle(IntPtr h);

    const long RVA_KEY1 = 0x53155E8;
    const long RVA_KEY2 = 0x53155F0;
    const long RVA_FLAG = 0x530FE40;

    static byte[] Read(IntPtr h, long addr, int size) {
        byte[] buf = new byte[size];
        IntPtr got;
        if (!ReadProcessMemory(h, new IntPtr(addr), buf, size, out got) || (int)got != size)
            throw new Exception("ReadProcessMemory failed at 0x" + addr.ToString("x"));
        return buf;
    }

    static string ReadKey(IntPtr h, long slot) {
        byte[] ptrBuf = Read(h, slot, 8);
        long ptr = BitConverter.ToInt64(ptrBuf, 0);
        if (ptr == 0) return "";
        byte[] hdr = Read(h, ptr, 0x20);
        long len = BitConverter.ToInt64(hdr, 0x18);
        if (len <= 0 || len > (1 << 20)) return "";
        return Convert.ToBase64String(Read(h, ptr + 0x20, (int)len));
    }

    public static string ReadJson(int pid, long baseAddr) {
        IntPtr h = OpenProcess(0x0400 | 0x0010, false, pid);
        if (h == IntPtr.Zero) throw new Exception("OpenProcess failed: " + Marshal.GetLastWin32Error());
        try {
            int flag = Read(h, baseAddr + RVA_FLAG, 1)[0];
            string k1 = ReadKey(h, baseAddr + RVA_KEY1);
            string k2 = ReadKey(h, baseAddr + RVA_KEY2);
            return "{\"pid\":" + pid + ",\"base\":\"0x" + baseAddr.ToString("x") + "\",\"flag\":" + flag
                + ",\"key1\":\"" + k1 + "\",\"key2\":\"" + k2 + "\"}";
        } finally { CloseHandle(h); }
    }
}
"@

$p = Get-Process -Name PetitPlanet -ErrorAction SilentlyContinue | Select-Object -First 1
$out = '{"pid":0}'
if ($p) {
  $mod = $p.Modules | Where-Object { $_.ModuleName -eq 'GameAssembly.dll' } | Select-Object -First 1
  if ($mod) {
    try { $out = [PPKeyReader]::ReadJson($p.Id, [int64]$mod.BaseAddress) }
    catch { $out = '{"pid":' + $p.Id + ',"error":"' + ($_.Exception.Message -replace '"', "'") + '"}' }
  }
}
if ($OutFile) { Set-Content -Path $OutFile -Value $out -Encoding ascii }
else { Write-Output $out }
