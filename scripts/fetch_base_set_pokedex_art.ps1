$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repoRoot = Split-Path -Parent $PSScriptRoot
$imageDir = Join-Path $repoRoot 'market-data\images'

# Chinese Base Set card number -> National Pokédex number.
# These are not the same numbering system; e.g. card 025 Dewgong is Pokédex 0087.
$mapping = @(
  @{ card = 18; dex = 148; name = 'Dragonair' },
  @{ card = 19; dex = 51;  name = 'Dugtrio' },
  @{ card = 20; dex = 125; name = 'Electabuzz' },
  @{ card = 21; dex = 101; name = 'Electrode' },
  @{ card = 22; dex = 17;  name = 'Pidgeotto' },
  @{ card = 23; dex = 59;  name = 'Arcanine' },
  @{ card = 24; dex = 5;   name = 'Charmeleon' },
  @{ card = 25; dex = 87;  name = 'Dewgong' },
  @{ card = 26; dex = 147; name = 'Dratini' },
  @{ card = 27; dex = 83;  name = "Farfetch'd" },
  @{ card = 28; dex = 58;  name = 'Growlithe' },
  @{ card = 29; dex = 93;  name = 'Haunter' },
  @{ card = 30; dex = 2;   name = 'Ivysaur' },
  @{ card = 31; dex = 124; name = 'Jynx' },
  @{ card = 32; dex = 64;  name = 'Kadabra' },
  @{ card = 33; dex = 14;  name = 'Kakuna' },
  @{ card = 34; dex = 67;  name = 'Machoke' },
  @{ card = 35; dex = 129; name = 'Magikarp' },
  @{ card = 36; dex = 126; name = 'Magmar' },
  @{ card = 37; dex = 33;  name = 'Nidorino' },
  @{ card = 38; dex = 61;  name = 'Poliwhirl' },
  @{ card = 39; dex = 137; name = 'Porygon' },
  @{ card = 40; dex = 20;  name = 'Raticate' },
  @{ card = 41; dex = 86;  name = 'Seel' },
  @{ card = 42; dex = 8;   name = 'Wartortle' },
  @{ card = 43; dex = 63;  name = 'Abra' },
  @{ card = 44; dex = 1;   name = 'Bulbasaur' },
  @{ card = 45; dex = 10;  name = 'Caterpie' },
  @{ card = 46; dex = 4;   name = 'Charmander' },
  @{ card = 47; dex = 50;  name = 'Diglett' },
  @{ card = 48; dex = 84;  name = 'Doduo' },
  @{ card = 49; dex = 96;  name = 'Drowzee' },
  @{ card = 50; dex = 92;  name = 'Gastly' },
  @{ card = 51; dex = 109; name = 'Koffing' },
  @{ card = 52; dex = 66;  name = 'Machop' },
  @{ card = 53; dex = 81;  name = 'Magnemite' },
  @{ card = 54; dex = 11;  name = 'Metapod' },
  @{ card = 55; dex = 32;  name = 'Nidoran♂' },
  @{ card = 56; dex = 95;  name = 'Onix' },
  @{ card = 57; dex = 16;  name = 'Pidgey' },
  @{ card = 58; dex = 25;  name = 'Pikachu' },
  @{ card = 59; dex = 60;  name = 'Poliwag' },
  @{ card = 60; dex = 77;  name = 'Ponyta' },
  @{ card = 61; dex = 19;  name = 'Rattata' },
  @{ card = 62; dex = 27;  name = 'Sandshrew' },
  @{ card = 63; dex = 7;   name = 'Squirtle' },
  @{ card = 64; dex = 121; name = 'Starmie' },
  @{ card = 65; dex = 120; name = 'Staryu' },
  @{ card = 66; dex = 114; name = 'Tangela' },
  @{ card = 67; dex = 100; name = 'Voltorb' },
  @{ card = 68; dex = 37;  name = 'Vulpix' },
  @{ card = 69; dex = 13;  name = 'Weedle' }
)

$pngSignature = [byte[]](137, 80, 78, 71, 13, 10, 26, 10)
$downloaded = 0
$skipped = 0
$failures = [System.Collections.Generic.List[string]]::new()

foreach ($entry in $mapping) {
  $cardNumber = '{0:D3}' -f $entry.card
  $dexNumber = '{0:D4}' -f $entry.dex
  # Existing 053.png is a duplicate Magikarp image; keep Magnemite separate.
  $fileName = if ($entry.card -eq 53) { '053-magnemite.png' } else { "$cardNumber.png" }
  $targetPath = Join-Path $imageDir $fileName
  if (Test-Path -LiteralPath $targetPath) {
    $skipped += 1
    continue
  }

  $tempPath = Join-Path $imageDir ".$cardNumber.png.download"
  try {
    $pageUrl = "https://tw.portal-pokemon.com/play/pokedex/$dexNumber/"
    $page = Invoke-WebRequest -Uri $pageUrl -TimeoutSec 30
    if ($page.Content -notmatch "zukan_id.{0,16}$dexNumber") {
      throw "Official page did not confirm Pokédex number $dexNumber ($($entry.name))."
    }
    $imageMatch = [regex]::Match($page.Content, 'file_name.{0,24}(/images/pokedex/[a-f0-9]+\.png)')
    if (-not $imageMatch.Success) {
      throw "Could not find the official PNG path for Pokédex $dexNumber ($($entry.name))."
    }
    $imageUrl = "https://tw.portal-pokemon.com$($imageMatch.Groups[1].Value)"
    $imageResponse = Invoke-WebRequest -Uri $imageUrl -OutFile $tempPath -PassThru -TimeoutSec 30
    if ($imageResponse.Headers['Content-Type'] -notmatch '^image/png') {
      throw "Official image response was not PNG for card $cardNumber ($($entry.name))."
    }
    $bytes = [System.IO.File]::ReadAllBytes($tempPath)
    if ($bytes.Length -lt 8192 -or $bytes.Length -lt $pngSignature.Length) {
      throw "Downloaded file is too small to be valid artwork for card $cardNumber."
    }
    for ($i = 0; $i -lt $pngSignature.Length; $i += 1) {
      if ($bytes[$i] -ne $pngSignature[$i]) { throw "Downloaded file is not a valid PNG for card $cardNumber." }
    }
    Move-Item -LiteralPath $tempPath -Destination $targetPath
    $downloaded += 1
    Write-Output "Downloaded $cardNumber.png <- Pokédex $dexNumber ($($entry.name))"
  } catch {
    $failures.Add("$cardNumber ($($entry.name)): $($_.Exception.Message)")
    Write-Warning $failures[$failures.Count - 1]
  }
}

Write-Output "Finished: downloaded=$downloaded, already-present=$skipped, failed=$($failures.Count)."
if ($failures.Count -gt 0) { throw ($failures -join [Environment]::NewLine) }
