using System.Runtime.InteropServices;

namespace Karaoke.Native.MicMonitor;

internal sealed record AudioDeviceInfo(string Id, string Label, bool IsDefault);

/// <summary>
/// Lista os dispositivos ativos pelo MMDevice API (o mesmo "nome amigável" que o Chrome mostra
/// em enumerateDevices) e casa o label vindo do navegador com um dispositivo do Windows.
/// </summary>
internal static class DeviceCatalog
{
    public static IMMDeviceEnumerator CreateEnumerator() => (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();

    public static List<AudioDeviceInfo> List(EDataFlow flow)
    {
        var enumerator = CreateEnumerator();
        string? defaultId = null;
        if (enumerator.GetDefaultAudioEndpoint(flow, ERole.Multimedia, out var def) >= 0)
        {
            def.GetId(out defaultId);
            Marshal.ReleaseComObject(def);
        }

        var result = new List<AudioDeviceInfo>();
        Hr.Check(enumerator.EnumAudioEndpoints(flow, DeviceState.Active, out var collection), "EnumAudioEndpoints");
        collection.GetCount(out uint count);
        for (uint i = 0; i < count; i++)
        {
            if (collection.Item(i, out var device) < 0) continue;
            device.GetId(out string id);
            result.Add(new AudioDeviceInfo(id, FriendlyName(device) ?? id, id == defaultId));
            Marshal.ReleaseComObject(device);
        }
        Marshal.ReleaseComObject(collection);
        Marshal.ReleaseComObject(enumerator);
        return result;
    }

    public static string? FriendlyName(IMMDevice device)
    {
        if (device.OpenPropertyStore(0 /* STGM_READ */, out var store) < 0) return null;
        try
        {
            var key = PropertyKey.DeviceFriendlyName;
            if (store.GetValue(ref key, out var value) < 0) return null;
            string? name = value.AsString();
            if (value.pointerValue != IntPtr.Zero) NativeMethods.CoTaskMemFree(value.pointerValue);
            return name;
        }
        finally
        {
            Marshal.ReleaseComObject(store);
        }
    }

    /// <summary>
    /// Resolve o dispositivo: label vazio → padrão do Windows; igualdade exata; igualdade sem o
    /// prefixo que o Chrome põe nos itens padrão ("Padrão - ", "Default - ", "Comunicação - "...);
    /// por fim "contém" ignorando maiúsculas. Não achou → DEVICE_NOT_FOUND.
    /// </summary>
    public static AudioDeviceInfo Resolve(EDataFlow flow, string? label)
    {
        var devices = List(flow);
        string kind = flow == EDataFlow.Capture ? "microfone" : "saída de áudio";
        if (devices.Count == 0)
            throw new AudioException("DEVICE_NOT_FOUND", $"Nenhum dispositivo de {kind} ativo.");

        if (string.IsNullOrWhiteSpace(label) || IsDefaultAlias(label))
            return devices.FirstOrDefault(d => d.IsDefault) ?? devices[0];

        var match = MatchLabel(devices.Select(d => d.Label).ToList(), label);
        if (match >= 0) return devices[match];
        throw new AudioException("DEVICE_NOT_FOUND", $"Não encontrei o dispositivo de {kind} \"{label}\".");
    }

    /// <summary>Índice do melhor candidato para o label (ou -1). Público para testes.</summary>
    public static int MatchLabel(IReadOnlyList<string> candidates, string label)
    {
        string wanted = label.Trim();
        for (int i = 0; i < candidates.Count; i++)
            if (string.Equals(candidates[i], wanted, StringComparison.Ordinal)) return i;

        string stripped = StripChromePrefix(wanted);
        for (int i = 0; i < candidates.Count; i++)
            if (string.Equals(candidates[i], stripped, StringComparison.OrdinalIgnoreCase)) return i;

        for (int i = 0; i < candidates.Count; i++)
        {
            var c = candidates[i];
            if (c.Contains(stripped, StringComparison.OrdinalIgnoreCase) ||
                stripped.Contains(c, StringComparison.OrdinalIgnoreCase))
                return i;
        }
        return -1;
    }

    private static readonly string[] ChromePrefixes =
        ["Padrão - ", "Default - ", "Comunicação - ", "Comunicações - ", "Communications - "];

    private static string StripChromePrefix(string label)
    {
        foreach (var prefix in ChromePrefixes)
            if (label.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return label[prefix.Length..].Trim();
        return label;
    }

    private static bool IsDefaultAlias(string label) =>
        label.Trim() is "default" or "padrão" or "Padrão" or "Default";

    public static IMMDevice Open(string id)
    {
        var enumerator = CreateEnumerator();
        try
        {
            Hr.Check(enumerator.GetDevice(id, out var device), "GetDevice", "DEVICE_NOT_FOUND");
            return device;
        }
        finally
        {
            Marshal.ReleaseComObject(enumerator);
        }
    }
}
