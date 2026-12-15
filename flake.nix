{
  description = "endjoy development shell";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
    in
    {
      # Toolchain and system libraries for the Tauri desktop shell.
      # The daemon and web client need only Bun.
      devShells.${system}.default = pkgs.mkShell {
        nativeBuildInputs = with pkgs; [
          cargo
          rustc
          pkg-config
        ];
        buildInputs = with pkgs; [
          webkitgtk_4_1
          gtk3
          libsoup_3
          openssl
        ];
      };
    };
}
