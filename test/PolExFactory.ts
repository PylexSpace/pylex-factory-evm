import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import {
  getAddress,
  zeroAddress,
  parseEther,
  parseUnits,
  keccak256,
  encodePacked,
  hexToBigInt,
  type Address,
  type Hex,
} from "viem";
import type { NetworkConnection } from "hardhat/types";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

type Viem     = NetworkConnection["viem"];
type NH       = NetworkConnection["networkHelpers"];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Contract = Awaited<ReturnType<Viem["deployContract"]>>;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function randomSalt(): Hex {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `0x${Buffer.from(bytes).toString("hex")}` as Hex;
}

async function deploySystem(
  viem: Viem,
  ownerAddress: Address,
  withdrawAddress: Address
) {
  const feeLessFactory = await viem.deployContract("PolExFactory");

  const ownerClient = await viem.getWalletClient(ownerAddress);
  await feeLessFactory.write.createWalletFactory([withdrawAddress, zeroAddress], {
    account: ownerClient.account,
  });

  const walletFactoryAddress = (await feeLessFactory.read.getWalletFactory([
    ownerAddress,
  ])) as Address;

  const walletFactory = await viem.getContractAt("PolExWalletFactory", walletFactoryAddress);

  return { feeLessFactory, walletFactory };
}

async function mintAndDeposit(
  viem: Viem,
  mockToken: Contract,
  walletAddr: Address,
  recipient: Address,
  amount: bigint
) {
  const deployerClient = (await viem.getWalletClients())[0];
  await mockToken.write.mint([recipient, amount], {
    account: deployerClient.account,
  });
  const userClient = await viem.getWalletClient(recipient);
  await mockToken.write.approve([walletAddr, amount], {
    account: userClient.account,
  });
  const wallet = await viem.getContractAt("DepositWallet", walletAddr);
  await wallet.write.depositToken([mockToken.address, amount], {
    account: userClient.account,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Suite
// ─────────────────────────────────────────────────────────────────────────────

describe("FeeLessFactory + WalletFactory + DepositWallet", async () => {
  // Shared network connection — a fresh blockchain simulation per top-level suite
  let viem: Viem;
  let networkHelpers: NH;

  let deployer: Address;
  let owner: Address;
  let sweeper: Address;
  let user: Address;
  let withdrawTo: Address;

  let feeLessFactory: Contract;
  let walletFactory: Contract;
  let mockToken: Contract;

  // Snapshot restored before each test for full isolation
  let snapshot: Awaited<ReturnType<NH["takeSnapshot"]>>;

  before(async () => {
    ({ viem, networkHelpers } = await hre.network.connect());

    const walletClients = await viem.getWalletClients();
    deployer  = walletClients[0].account.address;
    owner     = walletClients[1].account.address;
    sweeper   = walletClients[2].account.address;
    user      = walletClients[3].account.address;
    withdrawTo = walletClients[4].account.address;

    // Deploy MockERC20 once
    const deployerClient = walletClients[0];
    mockToken = await viem.deployContract("MockERC20", ["Mock USDC", "mUSDC", 6], {
      walletClient: deployerClient,
    });

    // Deploy the system once
    ({ feeLessFactory, walletFactory } = await deploySystem(viem, owner, withdrawTo));

    // Take base snapshot — restored before every test
    snapshot = await networkHelpers.takeSnapshot();
  });

  beforeEach(async () => {
    await snapshot.restore();
  });

  // ───────────────────────────── FeeLessFactory ───────────────────────────

  describe("PolExFactory", async () => {
    describe("constructor", async () => {
      it("deploys master implementations via CREATE2", async () => {
        const factoryImpl = (await feeLessFactory.read.factoryImplementation()) as Address;
        const walletImpl  = (await feeLessFactory.read.walletImplementation())  as Address;
        assert.notEqual(factoryImpl, zeroAddress);
        assert.notEqual(walletImpl,  zeroAddress);
      });

      it("master implementations have deployed bytecode", async () => {
        const publicClient = await viem.getPublicClient();
        const factoryImpl  = (await feeLessFactory.read.factoryImplementation()) as Address;
        const walletImpl   = (await feeLessFactory.read.walletImplementation())  as Address;
        const codeF = await publicClient.getBytecode({ address: factoryImpl });
        const codeW = await publicClient.getBytecode({ address: walletImpl  });
        assert.ok((codeF ?? "0x").length > 2, "factory implementation has no code");
        assert.ok((codeW ?? "0x").length > 2, "wallet implementation has no code");
      });
    });

    describe("createWalletFactory", async () => {
      it("stores the deployed WalletFactory address", async () => {
        const stored = (await feeLessFactory.read.getWalletFactory([owner])) as Address;
        assert.notEqual(stored, zeroAddress);
      });

      it("emits WalletFactoryCreated with correct args", async () => {
        const fresh     = await viem.deployContract("FeeLessFactory");
        const predicted = (await fresh.read.computeWalletFactoryAddress([owner])) as Address;

        const ownerClient  = await viem.getWalletClient(owner);
        const publicClient = await viem.getPublicClient();

        const hash    = await fresh.write.createWalletFactory([withdrawTo, zeroAddress], {
          account: ownerClient.account,
        });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });

        const sig = keccak256(
          encodePacked(["string"], ["WalletFactoryCreated(address,address)"])
        );
        const log = receipt.logs.find((l) => l.topics[0] === sig);
        assert.ok(log, "WalletFactoryCreated event not found");
        assert.equal(
          getAddress(`0x${log!.topics[1]!.slice(26)}`),
          getAddress(owner),
          "owner mismatch in event"
        );
        assert.equal(
          getAddress(`0x${log!.topics[2]!.slice(26)}`),
          getAddress(predicted),
          "factory address mismatch in event"
        );
      });

      it("reverts AlreadyHasFactory on second call", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.revertWithCustomError(
          feeLessFactory.write.createWalletFactory([withdrawTo, zeroAddress], {
            account: ownerClient.account,
          }),
          feeLessFactory,
          "AlreadyHasFactory"
        );
      });

      it("reverts ZeroAddress when withdrawAddress is zero", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.revertWithCustomError(
          feeLessFactory.write.createWalletFactory([zeroAddress, zeroAddress], {
            account: userClient.account,
          }),
          feeLessFactory,
          "ZeroAddress"
        );
      });

      it("two different users get different factory addresses", async () => {
        const userClient = await viem.getWalletClient(user);
        await feeLessFactory.write.createWalletFactory([withdrawTo, zeroAddress], {
          account: userClient.account,
        });
        const ownerFactory = await feeLessFactory.read.getWalletFactory([owner]);
        const userFactory  = await feeLessFactory.read.getWalletFactory([user]);
        assert.notEqual(ownerFactory, userFactory);
      });

      it("sets correct owner on WalletFactory clone", async () => {
        assert.equal(await walletFactory.read.owner(), getAddress(owner));
      });

      it("sets correct withdrawAddress on WalletFactory clone", async () => {
        assert.equal(await walletFactory.read.withdrawAddress(), getAddress(withdrawTo));
      });
    });

    describe("computeWalletFactoryAddress", async () => {
      it("matches the actually deployed address", async () => {
        const predicted = getAddress((await feeLessFactory.read.computeWalletFactoryAddress([owner])) as Address);
        const actual    = getAddress((await feeLessFactory.read.getWalletFactory([owner])) as Address);
        assert.equal(predicted, actual);
      });
    });

    // describe("computeDepositWalletAddress", async () => {
    //   it("predicts DepositWallet address before createWallet is called", async () => {
    //     const salt = randomSalt();
    //     const predicted = getAddress(
    //       (await feeLessFactory.read.computeDepositWalletAddress([owner, salt])) as Address
    //     );

    //     const ownerClient = await viem.getWalletClient(owner);
    //     await walletFactory.write.createWallet([salt], { account: ownerClient.account });

    //     const actual = getAddress((await walletFactory.read.getWalletBySalt([salt])) as Address);
    //     assert.equal(predicted, actual);
    //   });
    // });
  });

  // ───────────────────────────── WalletFactory ────────────────────────────

  describe("PolExWalletFactory", async () => {
    describe("createWallet", async () => {
      it("deploys a DepositWallet clone with bytecode", async () => {
        const salt        = randomSalt();
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.createWallet([salt], { account: ownerClient.account });

        const addr         = (await walletFactory.read.getWalletBySalt([salt])) as Address;
        const publicClient = await viem.getPublicClient();
        const code         = await publicClient.getBytecode({ address: addr });
        assert.notEqual(addr, zeroAddress);
        assert.ok((code ?? "0x").length > 2, "DepositWallet has no code");
      });

      it("emits WalletCreated with the predicted address", async () => {
        const salt        = randomSalt();
        const predicted   = getAddress((await walletFactory.read.computeWalletAddress([salt])) as Address);
        const ownerClient = await viem.getWalletClient(owner);

        await viem.assertions.emitWithArgs(
          walletFactory.write.createWallet([salt], { account: ownerClient.account }),
          walletFactory,
          "WalletCreated",
          [predicted, salt]
        );
      });

      it("reverts WalletAlreadyExists on duplicate salt", async () => {
        const salt        = randomSalt();
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.createWallet([salt], { account: ownerClient.account });

        await viem.assertions.revertWithCustomError(
          walletFactory.write.createWallet([salt], { account: ownerClient.account }),
          walletFactory,
          "WalletAlreadyExists"
        );
      });

      it("reverts OnlyOwner when called by non-owner", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.revertWithCustomError(
          walletFactory.write.createWallet([randomSalt()], { account: userClient.account }),
          walletFactory,
          "OnlyOwner"
        );
      });

      it("sets WalletFactory as DepositWallet owner", async () => {
        const salt        = randomSalt();
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.createWallet([salt], { account: ownerClient.account });

        const addr   = (await walletFactory.read.getWalletBySalt([salt])) as Address;
        const wallet = await viem.getContractAt("DepositWallet", addr);
        assert.equal(await wallet.read.owner(), getAddress(walletFactory.address));
      });
    });

    describe("setAutoSweepWallet", async () => {
      it("owner can set sweeper and emits AutoSweepWalletUpdated", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.emitWithArgs(
          walletFactory.write.setAutoSweepWallet([sweeper], { account: ownerClient.account }),
          walletFactory,
          "AutoSweepWalletUpdated",
          [zeroAddress, getAddress(sweeper)]
        );
        assert.equal(await walletFactory.read.autoSweepWallet(), getAddress(sweeper));
      });

      it("owner can disable sweeper by setting address(0)", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.setAutoSweepWallet([sweeper],     { account: ownerClient.account });
        await walletFactory.write.setAutoSweepWallet([zeroAddress], { account: ownerClient.account });
        assert.equal(await walletFactory.read.autoSweepWallet(), zeroAddress);
      });

      it("reverts OnlyOwner for non-owner", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.revertWithCustomError(
          walletFactory.write.setAutoSweepWallet([sweeper], { account: userClient.account }),
          walletFactory,
          "OnlyOwner"
        );
      });
    });

    describe("withdrawEthBySalt", async () => {
      let salt: Hex;
      let walletAddr: Address;

      beforeEach(async () => {
        salt = randomSalt();
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.createWallet([salt], { account: ownerClient.account });
        walletAddr = (await walletFactory.read.getWalletBySalt([salt])) as Address;

        const userClient = await viem.getWalletClient(user);
        await userClient.sendTransaction({ to: walletAddr, value: parseEther("1") });
      });

      it("withdraws full ETH balance when amount=0", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.balancesHaveChanged(
          walletFactory.write.withdrawEthBySalt([salt, 0n], { account: ownerClient.account }),
          [{ address: withdrawTo, amount: parseEther("1") }]
        );
      });

      it("withdraws partial ETH amount", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.balancesHaveChanged(
          walletFactory.write.withdrawEthBySalt([salt, parseEther("0.5")], { account: ownerClient.account }),
          [{ address: withdrawTo, amount: parseEther("0.5") }]
        );
      });

      it("emits EthWithdrawnFromWallet with actual amount", async () => {
        const ownerClient  = await viem.getWalletClient(owner);
        const publicClient = await viem.getPublicClient();

        const hash    = await walletFactory.write.withdrawEthBySalt([salt, 0n], {
          account: ownerClient.account,
        });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });

        const sig = keccak256(
          encodePacked(["string"], ["EthWithdrawnFromWallet(address,uint256)"])
        );
        const log = receipt.logs.find((l) => l.topics[0] === sig);
        assert.ok(log, "EthWithdrawnFromWallet event not found");
        assert.equal(hexToBigInt(log!.data as Hex), parseEther("1"));
      });

      it("reverts WalletNotFound for unknown salt", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.revertWithCustomError(
          walletFactory.write.withdrawEthBySalt([randomSalt(), 0n], { account: ownerClient.account }),
          walletFactory,
          "WalletNotFound"
        );
      });

      it("reverts OnlyOwner for non-owner", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.revertWithCustomError(
          walletFactory.write.withdrawEthBySalt([salt, 0n], { account: userClient.account }),
          walletFactory,
          "OnlyOwner"
        );
      });
    });

    describe("withdrawERC20BySalt", async () => {
      let salt: Hex;
      let walletAddr: Address;
      const depositAmount = parseUnits("100", 6);

      beforeEach(async () => {
        salt = randomSalt();
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.createWallet([salt], { account: ownerClient.account });
        walletAddr = (await walletFactory.read.getWalletBySalt([salt])) as Address;
        await mintAndDeposit(viem, mockToken, walletAddr, user, depositAmount);
      });

      it("withdraws full token balance when amount=0", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.withdrawERC20BySalt([salt, mockToken.address, 0n], {
          account: ownerClient.account,
        });
        assert.equal(await mockToken.read.balanceOf([withdrawTo]), depositAmount);
      });

      it("withdraws partial token amount", async () => {
        const partial     = parseUnits("40", 6);
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.withdrawERC20BySalt([salt, mockToken.address, partial], {
          account: ownerClient.account,
        });
        assert.equal(await mockToken.read.balanceOf([withdrawTo]), partial);
      });

      it("emits TokenWithdrawnFromWallet with actual amount", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.emitWithArgs(
          walletFactory.write.withdrawERC20BySalt([salt, mockToken.address, 0n], {
            account: ownerClient.account,
          }),
          walletFactory,
          "TokenWithdrawnFromWallet",
          [getAddress(walletAddr), getAddress(mockToken.address as Address), depositAmount]
        );
      });
    });

    describe("withdrawAllEth", async () => {
      let salts: Hex[];
      const ethPerWallet = parseEther("1");

      beforeEach(async () => {
        salts = [randomSalt(), randomSalt(), randomSalt()];
        const ownerClient = await viem.getWalletClient(owner);
        const userClient  = await viem.getWalletClient(user);

        for (const s of salts) {
          await walletFactory.write.createWallet([s], { account: ownerClient.account });
          const addr = (await walletFactory.read.getWalletBySalt([s])) as Address;
          await userClient.sendTransaction({ to: addr, value: ethPerWallet });
        }
      });

      it("sweeps ETH from all wallets", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.balancesHaveChanged(
          walletFactory.write.withdrawAllEth([salts], { account: ownerClient.account }),
          [{ address: withdrawTo, amount: ethPerWallet * BigInt(salts.length) }]
        );
      });

      it("sweeper can call withdrawAllEth", async () => {
        const ownerClient   = await viem.getWalletClient(owner);
        const sweeperClient = await viem.getWalletClient(sweeper);
        await walletFactory.write.setAutoSweepWallet([sweeper], { account: ownerClient.account });
        // Should not throw
        await walletFactory.write.withdrawAllEth([salts], { account: sweeperClient.account });
      });

      it("reverts EmptyArray for empty salts", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.revertWithCustomError(
          walletFactory.write.withdrawAllEth([[]], { account: ownerClient.account }),
          walletFactory,
          "EmptyArray"
        );
      });

      it("reverts OnlyOwnerOrSweeper for unauthorized caller", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.revertWithCustomError(
          walletFactory.write.withdrawAllEth([salts], { account: userClient.account }),
          walletFactory,
          "OnlyOwnerOrSweeper"
        );
      });

      it("skips wallets with zero ETH balance", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        // Drain first wallet
        await walletFactory.write.withdrawEthBySalt([salts[0], 0n], {
          account: ownerClient.account,
        });

        await viem.assertions.balancesHaveChanged(
          walletFactory.write.withdrawAllEth([salts], { account: ownerClient.account }),
          [{ address: withdrawTo, amount: ethPerWallet * 2n }]
        );
      });
    });

    describe("withdrawAllERC20", async () => {
      let salts: Hex[];
      const tokenPerWallet = parseUnits("50", 6);

      beforeEach(async () => {
        salts = [randomSalt(), randomSalt()];
        const ownerClient = await viem.getWalletClient(owner);

        for (const s of salts) {
          await walletFactory.write.createWallet([s], { account: ownerClient.account });
          const addr = (await walletFactory.read.getWalletBySalt([s])) as Address;
          await mintAndDeposit(viem, mockToken, addr, user, tokenPerWallet);
        }
      });

      it("sweeps tokens from all wallets", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.withdrawAllERC20([mockToken.address, salts], {
          account: ownerClient.account,
        });
        assert.equal(
          await mockToken.read.balanceOf([withdrawTo]),
          tokenPerWallet * BigInt(salts.length)
        );
      });

      it("sweeper can call withdrawAllERC20", async () => {
        const ownerClient   = await viem.getWalletClient(owner);
        const sweeperClient = await viem.getWalletClient(sweeper);
        await walletFactory.write.setAutoSweepWallet([sweeper], { account: ownerClient.account });
        // Should not throw
        await walletFactory.write.withdrawAllERC20([mockToken.address, salts], {
          account: sweeperClient.account,
        });
      });

      it("reverts ZeroAddress for zero token address", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.revertWithCustomError(
          walletFactory.write.withdrawAllERC20([zeroAddress, salts], {
            account: ownerClient.account,
          }),
          walletFactory,
          "ZeroAddress"
        );
      });

      it("reverts EmptyArray for empty salts", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.revertWithCustomError(
          walletFactory.write.withdrawAllERC20([mockToken.address, []], {
            account: ownerClient.account,
          }),
          walletFactory,
          "EmptyArray"
        );
      });
    });
  });

  // ───────────────────────────── DepositWallet ────────────────────────────

  describe("DepositWallet", async () => {
    let wallet: Contract;
    let walletAddr: Address;
    let walletSalt: Hex;

    beforeEach(async () => {
      walletSalt = randomSalt();
      const ownerClient = await viem.getWalletClient(owner);
      await walletFactory.write.createWallet([walletSalt], { account: ownerClient.account });
      walletAddr = (await walletFactory.read.getWalletBySalt([walletSalt])) as Address;
      wallet = await viem.getContractAt("DepositWallet", walletAddr);
    });

    describe("receive (ETH deposit)", async () => {
      it("accepts ETH and emits EthDeposited", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.emitWithArgs(
          userClient.sendTransaction({ to: walletAddr, value: parseEther("1") }),
          wallet,
          "EthDeposited",
          [getAddress(user), parseEther("1")]
        );
      });

      it("reverts ZeroAmount on 0 ETH send", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.revertWithCustomError(
          userClient.sendTransaction({ to: walletAddr, value: 0n }),
          wallet,
          "ZeroAmount"
        );
      });

      it("updates ethBalance correctly", async () => {
        const userClient = await viem.getWalletClient(user);
        await userClient.sendTransaction({ to: walletAddr, value: parseEther("2") });
        assert.equal(await wallet.read.ethBalance(), parseEther("2"));
      });
    });

    describe("depositToken", async () => {
      const amount = parseUnits("100", 6);

      beforeEach(async () => {
        const deployerClient = (await viem.getWalletClients())[0];
        await mockToken.write.mint([user, amount], { account: deployerClient.account });
        const userClient = await viem.getWalletClient(user);
        await mockToken.write.approve([walletAddr, amount], { account: userClient.account });
      });

      it("transfers tokens and emits TokenDeposited", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.emitWithArgs(
          wallet.write.depositToken([mockToken.address, amount], { account: userClient.account }),
          wallet,
          "TokenDeposited",
          [getAddress(user), getAddress(mockToken.address as Address), amount]
        );
        assert.equal(await wallet.read.tokenBalance([mockToken.address]), amount);
      });

      it("reverts ZeroAddress for zero token address", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.revertWithCustomError(
          wallet.write.depositToken([zeroAddress, amount], { account: userClient.account }),
          wallet,
          "ZeroAddress"
        );
      });

      it("reverts ZeroAmount for zero amount", async () => {
        const userClient = await viem.getWalletClient(user);
        await viem.assertions.revertWithCustomError(
          wallet.write.depositToken([mockToken.address, 0n], { account: userClient.account }),
          wallet,
          "ZeroAmount"
        );
      });

      // it("reverts when allowance is insufficient", async () => {
      //   const userClient = await viem.getWalletClient(user);
      //   await mockToken.write.approve([walletAddr, 0n], { account: userClient.account });
      //   await viem.assertions.revertWith(
      //     wallet.write.depositToken([mockToken.address, amount], { account: userClient.account }),
      //     /ERC20InsufficientAllowance|transfer amount exceeds allowance/
      //   );
      // });
    });

    describe("withdrawEth", async () => {
      beforeEach(async () => {
        const userClient = await viem.getWalletClient(user);
        await userClient.sendTransaction({ to: walletAddr, value: parseEther("2") });
      });

      it("reverts OnlyOwner when called directly by EOA", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await viem.assertions.revertWithCustomError(
          wallet.write.withdrawEth([owner, 0n], { account: ownerClient.account }),
          wallet,
          "OnlyOwner"
        );
      });

      it("reverts InsufficientBalance on empty wallet", async () => {
        const emptySalt   = randomSalt();
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.createWallet([emptySalt], { account: ownerClient.account });
        await viem.assertions.revertWithCustomError(
          walletFactory.write.withdrawEthBySalt([emptySalt, 0n], { account: ownerClient.account }),
          wallet,
          "InsufficientBalance"
        );
      });

      it("reverts ZeroAddress when `to` is zero (via impersonation)", async () => {
        const factoryAddr = walletFactory.address as Address;
        await networkHelpers.impersonateAccount(factoryAddr);
        await networkHelpers.setBalance(factoryAddr, parseEther("10"));

        const factoryWalletClient = await viem.getWalletClient(factoryAddr);
        await viem.assertions.revertWithCustomError(
          wallet.write.withdrawEth([zeroAddress, 0n], { account: factoryWalletClient.account }),
          wallet,
          "ZeroAddress"
        );

        await networkHelpers.stopImpersonatingAccount(factoryAddr);
      });
    });

    describe("withdrawToken", async () => {
      const amount = parseUnits("200", 6);

      beforeEach(async () => {
        await mintAndDeposit(viem, mockToken, walletAddr, user, amount);
      });

      it("withdraws full token balance via factory", async () => {
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.withdrawERC20BySalt([walletSalt, mockToken.address, 0n], {
          account: ownerClient.account,
        });
        assert.equal(await mockToken.read.balanceOf([withdrawTo]), amount);
      });

      it("reverts InsufficientBalance on empty wallet via factory", async () => {
        const emptySalt   = randomSalt();
        const ownerClient = await viem.getWalletClient(owner);
        await walletFactory.write.createWallet([emptySalt], { account: ownerClient.account });
        await viem.assertions.revertWithCustomError(
          walletFactory.write.withdrawERC20BySalt([emptySalt, mockToken.address, 0n], {
            account: ownerClient.account,
          }),
          wallet,
          "InsufficientBalance"
        );
      });
    });

    describe("view functions", async () => {
      it("ethBalance returns correct value", async () => {
        const userClient = await viem.getWalletClient(user);
        await userClient.sendTransaction({ to: walletAddr, value: parseEther("3") });
        assert.equal(await wallet.read.ethBalance(), parseEther("3"));
      });

      it("tokenBalance returns correct value", async () => {
        const amt = parseUnits("77", 6);
        await mintAndDeposit(viem, mockToken, walletAddr, user, amt);
        assert.equal(await wallet.read.tokenBalance([mockToken.address]), amt);
      });
    });

    // describe("security", async () => {
    //   it("cannot re-initialize DepositWallet", async () => {
    //     const userClient = await viem.getWalletClient(user);
    //     await viem.assertions.revertWith(
    //       wallet.write.initialize([user], { account: userClient.account }),
    //       /InvalidInitialization|already initialized/
    //     );
    //   });
    // });
  });

  // ───────────────────────────── Deterministic addresses ──────────────────

  describe("Deterministic addresses", async () => {
    it("predicted WalletFactory address matches deployed address", async () => {
      const predicted = getAddress((await feeLessFactory.read.computeWalletFactoryAddress([owner])) as Address);
      const actual    = getAddress((await feeLessFactory.read.getWalletFactory([owner])) as Address);
      assert.equal(predicted, actual);
    });

    it("predicted DepositWallet address matches deployed address", async () => {
      const salt        = randomSalt();
      const predicted   = getAddress((await walletFactory.read.computeWalletAddress([salt])) as Address);
      const ownerClient = await viem.getWalletClient(owner);
      await walletFactory.write.createWallet([salt], { account: ownerClient.account });
      const actual = getAddress((await walletFactory.read.getWalletBySalt([salt])) as Address);
      assert.equal(predicted, actual);
    });

    // it("FeeLessFactory.computeDepositWalletAddress matches deployed address", async () => {
    //   const salt        = randomSalt();
    //   const predicted   = getAddress(
    //     (await feeLessFactory.read.computeDepositWalletAddress([owner, salt])) as Address
    //   );
    //   const ownerClient = await viem.getWalletClient(owner);
    //   await walletFactory.write.createWallet([salt], { account: ownerClient.account });
    //   const actual = getAddress((await walletFactory.read.getWalletBySalt([salt])) as Address);
    //   assert.equal(predicted, actual);
    // });

    it("two fresh FeeLessFactory instances predict consistent addresses for same owner", async () => {
      const factory1   = await viem.deployContract("FeeLessFactory");
      const factory2   = await viem.deployContract("FeeLessFactory");
      const userClient = await viem.getWalletClient(user);

      const predicted1 = getAddress((await factory1.read.computeWalletFactoryAddress([user])) as Address);
      const predicted2 = getAddress((await factory2.read.computeWalletFactoryAddress([user])) as Address);

      await factory1.write.createWalletFactory([withdrawTo, zeroAddress], { account: userClient.account });
      assert.equal(getAddress((await factory1.read.getWalletFactory([user])) as Address), predicted1);

      await factory2.write.createWalletFactory([withdrawTo, zeroAddress], { account: userClient.account });
      assert.equal(getAddress((await factory2.read.getWalletFactory([user])) as Address), predicted2);
    });
  });
});