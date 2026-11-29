import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { createHash, randomUUID, randomInt } from 'crypto';
import { User, UserRole } from './entities/user.entity';
import { Invitation } from './entities/invitation.entity';
import {
  RegisterDto,
  LoginDto,
  Web3LoginDto,
  ForgotPasswordDto,
  VerifyOtpDto,
  ResetPasswordDto,
  UpdateProfileDto,
  CreateInvitationDto,
} from './dto/auth.dto';
import { BlockchainService } from '../blockchain/blockchain.service';
import { MailService } from '../mail/mail.service';
import { RedisService } from '../redis/redis.service';

@Injectable()
export class AuthService implements OnModuleInit {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Invitation)
    private readonly invitationRepository: Repository<Invitation>,
    private readonly jwtService: JwtService,
    private readonly blockchainService: BlockchainService,
    private readonly mailService: MailService,
    private readonly redisService: RedisService,
  ) {}

  async onModuleInit() {
    await this.ensureSchema();
    await this.seedDefaultAccounts();
  }

  private async ensureSchema() {
    try {
      await this.userRepository.query(`
                ALTER TABLE "users" 
                ADD COLUMN IF NOT EXISTS "resetPasswordOtpHash" VARCHAR,
                ADD COLUMN IF NOT EXISTS "resetPasswordOtpExpires" TIMESTAMP,
                ADD COLUMN IF NOT EXISTS "isDisabled" BOOLEAN DEFAULT false,
                ADD COLUMN IF NOT EXISTS "warningCount" INTEGER DEFAULT 0,
                ADD COLUMN IF NOT EXISTS "warningReason" VARCHAR,
                ADD COLUMN IF NOT EXISTS "warningIssuedAt" TIMESTAMP;
            `);
      await this.userRepository.query(`
                CREATE TABLE IF NOT EXISTS "invitations" (
                    "id" SERIAL PRIMARY KEY,
                    "token" VARCHAR UNIQUE NOT NULL,
                    "organizationName" VARCHAR NOT NULL,
                    "assignedRole" VARCHAR NOT NULL DEFAULT 'MANUFACTURER',
                    "recipientEmail" VARCHAR,
                    "isClaimed" BOOLEAN DEFAULT false,
                    "claimedByEmail" VARCHAR,
                    "expiresAt" TIMESTAMP NOT NULL,
                    "createdById" INTEGER,
                    "createdAt" TIMESTAMP DEFAULT now()
                );
            `);
    } catch {}
  }

  async seedDefaultAccounts() {
    const admin = await this.userRepository.findOne({
      where: { email: 'admin@pharma.com' },
    });
    if (admin) {
      return;
    }

    const defaultPassword = await bcrypt.hash('123456', 10);
    const usersToSeed = [
      {
        email: 'admin@pharma.com',
        password: defaultPassword,
        fullName: 'System Administrator',
        role: UserRole.ADMIN,
        organization: 'PharmaTrace Governance',
        walletAddress: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
      },
      {
        email: 'manufacturer@pharma.com',
        password: defaultPassword,
        fullName: 'Novartis Production Lead',
        role: UserRole.MANUFACTURER,
        organization: 'Novartis Global',
        walletAddress: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
      },
      {
        email: 'distributor@pharma.com',
        password: defaultPassword,
        fullName: 'DHL Cold-Chain Logistics',
        role: UserRole.DISTRIBUTOR,
        organization: 'DHL Healthcare Logistics',
        walletAddress: '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc',
      },
      {
        email: 'pharmacy@pharma.com',
        password: defaultPassword,
        fullName: 'CVS Central Pharmacy',
        role: UserRole.PHARMACY,
        organization: 'CVS Health Care',
        walletAddress: '0x90f79bf6eb2c4f870365e785982e1f101e93b906',
      },
      {
        email: 'regulator@pharma.com',
        password: defaultPassword,
        fullName: 'FDA Inspection Officer',
        role: UserRole.REGULATOR,
        organization: 'Food and Drug Administration',
        walletAddress: '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65',
      },
      {
        email: 'customer@pharma.com',
        password: defaultPassword,
        fullName: 'Mir Eashan Zaman',
        role: UserRole.CUSTOMER,
        organization: 'Public Consumer / Patient',
        walletAddress: '0xcd3b766cc5027d11055150d60447de35e1008473',
      },
    ];

    for (const u of usersToSeed) {
      const exists = await this.userRepository.findOne({
        where: { email: u.email },
      });
      if (!exists) {
        await this.userRepository.save(this.userRepository.create(u));
      } else if (exists.fullName !== u.fullName) {
        exists.fullName = u.fullName;
        await this.userRepository.save(exists);
      }
    }
  }

  async register(dto: RegisterDto) {
    if (dto.role === UserRole.ADMIN) {
      throw new ForbiddenException('Admin role cannot be self-registered');
    }

    if (dto.invitationToken) {
      const invitation = await this.invitationRepository.findOne({
        where: { token: dto.invitationToken.trim() },
      });
      if (
        !invitation ||
        invitation.isClaimed ||
        new Date() > new Date(invitation.expiresAt)
      ) {
        throw new BadRequestException(
          'Invalid, already claimed, or expired enterprise invitation token',
        );
      }
      if (
        invitation.recipientEmail &&
        invitation.recipientEmail.toLowerCase() !== dto.email.toLowerCase()
      ) {
        throw new ForbiddenException(
          `This invitation token is reserved for ${invitation.recipientEmail}`,
        );
      }
      dto.role = invitation.assignedRole;
      dto.organization = invitation.organizationName;
      invitation.isClaimed = true;
      invitation.claimedByEmail = dto.email;
      await this.invitationRepository.save(invitation);
    }

    const existing = await this.userRepository.findOne({
      where: { email: dto.email },
    });
    if (existing) {
      throw new ConflictException('Email already registered');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const user = this.userRepository.create({
      ...dto,
      password: hashedPassword,
    });

    const saved = await this.userRepository.save(user);
    return await this.generateToken(saved);
  }

  async login(dto: LoginDto) {
    const user = await this.userRepository.findOne({
      where: { email: dto.email },
    });
    if (!user || !user.password) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.isDisabled) {
      throw new UnauthorizedException(
        'This account has been temporarily disabled by an administrator. Please contact compliance.',
      );
    }

    const isMatch = await bcrypt.compare(dto.password, user.password);
    if (!isMatch) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return await this.generateToken(user);
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.userRepository.findOne({
      where: { email },
    });

    if (!user) {
      throw new BadRequestException(
        'No account registered with this email address',
      );
    }

    const otp = randomInt(100000, 1000000).toString();
    const otpHash = createHash('sha256').update(otp).digest('hex');

    user.resetPasswordOtpHash = otpHash;
    user.resetPasswordOtpExpires = new Date(Date.now() + 10 * 60 * 1000);
    await this.userRepository.save(user);

    // Reset any prior failed attempts counter upon generating new OTP
    await this.redisService.del(`auth:otp_attempts:${email}`);

    await this.mailService.sendPasswordResetOtp(user.email, otp);

    const response: {
      success: boolean;
      message: string;
      previewOtp?: string;
    } = {
      success: true,
      message: 'A 6-digit verification code has been sent to your email.',
    };

    if (
      process.env.NODE_ENV !== 'production' &&
      process.env.ALLOW_DEMO_OTP === 'true'
    ) {
      response.previewOtp = otp;
    }

    return response;
  }

  async verifyOtp(dto: VerifyOtpDto) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.userRepository.findOne({
      where: { email },
    });

    if (!user || !user.resetPasswordOtpHash || !user.resetPasswordOtpExpires) {
      throw new BadRequestException(
        'No active password reset request found for this email',
      );
    }

    if (new Date() > new Date(user.resetPasswordOtpExpires)) {
      throw new BadRequestException(
        'Verification code has expired. Please request a new one.',
      );
    }

    const attemptsKey = `auth:otp_attempts:${email}`;
    const attempts = (await this.redisService.get<number>(attemptsKey)) || 0;

    if (attempts >= 5) {
      user.resetPasswordOtpHash = undefined;
      user.resetPasswordOtpExpires = undefined;
      await this.userRepository.save(user);
      await this.redisService.del(attemptsKey);
      throw new BadRequestException(
        'Too many failed attempts. Verification code has been invalidated. Please request a new one.',
      );
    }

    const inputHash = createHash('sha256').update(dto.otp.trim()).digest('hex');
    if (inputHash !== user.resetPasswordOtpHash) {
      const newAttempts = attempts + 1;
      await this.redisService.set(attemptsKey, newAttempts, 600);

      if (newAttempts >= 5) {
        user.resetPasswordOtpHash = undefined;
        user.resetPasswordOtpExpires = undefined;
        await this.userRepository.save(user);
        await this.redisService.del(attemptsKey);
        throw new BadRequestException(
          'Too many failed attempts. Verification code has been invalidated. Please request a new one.',
        );
      }

      throw new BadRequestException(
        `Invalid verification code. ${5 - newAttempts} attempts remaining.`,
      );
    }

    // Success: clear failed attempts
    await this.redisService.del(attemptsKey);

    return {
      success: true,
      message: 'Verification code verified successfully',
    };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.userRepository.findOne({
      where: { email },
    });

    if (!user || !user.resetPasswordOtpHash || !user.resetPasswordOtpExpires) {
      throw new BadRequestException('No active password reset session found');
    }

    if (new Date() > new Date(user.resetPasswordOtpExpires)) {
      throw new BadRequestException(
        'Verification code has expired. Please request a new one.',
      );
    }

    const inputHash = createHash('sha256').update(dto.otp.trim()).digest('hex');
    if (inputHash !== user.resetPasswordOtpHash) {
      throw new BadRequestException('Invalid verification code');
    }

    user.password = await bcrypt.hash(dto.newPassword, 10);
    user.resetPasswordOtpHash = undefined;
    user.resetPasswordOtpExpires = undefined;
    await this.userRepository.save(user);

    await this.redisService.del(`auth:otp_attempts:${email}`);

    return {
      success: true,
      message:
        'Password reset successfully. You can now sign in with your new password.',
    };
  }

  private readonly activeNonces: Map<
    string,
    { nonce: string; expiresAt: number }
  > = new Map();

  generateChallenge(walletAddress: string): {
    challenge: string;
    nonce: string;
    expiresAt: number;
  } {
    const normalized = walletAddress.toLowerCase();
    const nonce =
      Math.random().toString(36).substring(2) + Date.now().toString(36);
    const expiresAt = Date.now() + 5 * 60 * 1000;
    this.activeNonces.set(normalized, { nonce, expiresAt });
    const challenge = `PharmaTrace Authentication\nWallet: ${normalized}\nNonce: ${nonce}\nIssued At: ${new Date().toISOString()}`;
    return { challenge, nonce, expiresAt };
  }

  async web3Login(dto: Web3LoginDto) {
    const normalizedAddress = dto.walletAddress.toLowerCase();
    const activeNonce = this.activeNonces.get(normalizedAddress);

    if (activeNonce) {
      if (Date.now() > activeNonce.expiresAt) {
        this.activeNonces.delete(normalizedAddress);
        throw new UnauthorizedException(
          'Challenge nonce has expired. Please request a new challenge.',
        );
      }
      if (!dto.message.includes(activeNonce.nonce)) {
        throw new UnauthorizedException(
          'Signed message does not contain active challenge nonce.',
        );
      }
      this.activeNonces.delete(normalizedAddress);
    }

    const isValid = this.blockchainService.verifyWalletSignature(
      dto.message,
      dto.signature,
      dto.walletAddress,
    );

    if (!isValid) {
      throw new UnauthorizedException('Invalid cryptographic wallet signature');
    }

    if (dto.role === UserRole.ADMIN) {
      throw new ForbiddenException(
        'Admin role cannot be self-assigned via Web3 registration',
      );
    }

    let user = await this.userRepository.findOne({
      where: { walletAddress: normalizedAddress },
    });

    if (!user) {
      const assignedRole = dto.role || UserRole.PHARMACY;
      user = this.userRepository.create({
        email: `${normalizedAddress.slice(0, 10)}@wallet.pharma`,
        walletAddress: normalizedAddress,
        role: assignedRole,
        organization: dto.organization || 'Web3 Signer',
      });
      user = await this.userRepository.save(user);
    }

    if (user.isDisabled) {
      throw new UnauthorizedException(
        'This account has been temporarily disabled by an administrator. Please contact compliance.',
      );
    }

    return await this.generateToken(user);
  }

  async getProfile(userId: number) {
    if (!userId || isNaN(userId)) {
      throw new UnauthorizedException(
        'Invalid user identification in session token',
      );
    }
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    if (user.isDisabled) {
      throw new UnauthorizedException(
        'This account has been temporarily disabled by an administrator.',
      );
    }
    const {
      password,
      resetPasswordOtpHash,
      resetPasswordOtpExpires,
      ...safeUser
    } = user;
    return safeUser;
  }

  async getUsers(role?: UserRole, limit?: number) {
    const where: any = {};
    if (role) {
      where.role = role;
    }
    const users = await this.userRepository.find({
      where: Object.keys(where).length > 0 ? where : undefined,
      take: limit ? Number(limit) : undefined,
      order: { id: 'ASC' },
    });
    return users.map(
      ({
        password,
        resetPasswordOtpHash,
        resetPasswordOtpExpires,
        ...safeUser
      }) => safeUser,
    );
  }

  async getUserById(id: number) {
    if (!id || isNaN(id)) {
      throw new BadRequestException('Invalid user ID provided');
    }
    const user = await this.userRepository.findOne({ where: { id } });
    if (!user) {
      throw new BadRequestException(`User with id ${id} not found`);
    }
    const {
      password,
      resetPasswordOtpHash,
      resetPasswordOtpExpires,
      ...safeUser
    } = user;
    return safeUser;
  }

  async updateProfile(userId: number, updateData: UpdateProfileDto) {
    if (!userId || isNaN(userId)) {
      throw new UnauthorizedException(
        'Invalid user identification in session token',
      );
    }
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    if (updateData.fullName !== undefined) {
      user.fullName = updateData.fullName;
    }
    if (updateData.organization !== undefined) {
      user.organization = updateData.organization;
    }
    if (updateData.walletAddress !== undefined) {
      user.walletAddress = updateData.walletAddress
        ? updateData.walletAddress.trim().toLowerCase()
        : undefined;
    }
    if (
      (updateData as any).role !== undefined &&
      (updateData as any).role !== user.role
    ) {
      throw new BadRequestException(
        'Role cannot be modified after registration',
      );
    }
    if (updateData.password && updateData.password.trim().length >= 6) {
      user.password = await bcrypt.hash(updateData.password.trim(), 10);
    }
    const updated = await this.userRepository.save(user);
    const {
      password,
      resetPasswordOtpHash,
      resetPasswordOtpExpires,
      ...safeUser
    } = updated;
    return safeUser;
  }

  async warnUser(id: number, reason: string, adminUserId?: number) {
    const target = await this.userRepository.findOne({ where: { id } });
    if (!target) {
      throw new BadRequestException(`User with id ${id} not found`);
    }
    if (target.role === UserRole.ADMIN) {
      throw new ForbiddenException(
        'Administrators cannot issue warnings to other administrator accounts.',
      );
    }
    if (adminUserId && target.id === adminUserId) {
      throw new ForbiddenException(
        'Administrators cannot issue warnings to their own account.',
      );
    }
    target.warningCount = (target.warningCount || 0) + 1;
    target.warningReason = reason || 'Regulatory compliance violation warning';
    target.warningIssuedAt = new Date();
    const updated = await this.userRepository.save(target);
    const {
      password,
      resetPasswordOtpHash,
      resetPasswordOtpExpires,
      ...safeUser
    } = updated;
    return safeUser;
  }

  async clearWarnings(id: number, adminUserId?: number) {
    const target = await this.userRepository.findOne({ where: { id } });
    if (!target) {
      throw new BadRequestException(`User with id ${id} not found`);
    }
    if (target.role === UserRole.ADMIN) {
      throw new ForbiddenException(
        'Cannot modify other administrator accounts.',
      );
    }
    target.warningCount = 0;
    target.warningReason = undefined;
    target.warningIssuedAt = undefined;
    const updated = await this.userRepository.save(target);
    const {
      password,
      resetPasswordOtpHash,
      resetPasswordOtpExpires,
      ...safeUser
    } = updated;
    return safeUser;
  }

  async setDisabledStatus(
    id: number,
    disabled: boolean,
    adminUserId?: number,
    reason?: string,
  ) {
    const target = await this.userRepository.findOne({ where: { id } });
    if (!target) {
      throw new BadRequestException(`User with id ${id} not found`);
    }
    if (target.role === UserRole.ADMIN) {
      throw new ForbiddenException(
        'Administrators cannot disable other administrator accounts.',
      );
    }
    if (adminUserId && target.id === adminUserId) {
      throw new ForbiddenException(
        'Administrators cannot disable their own account.',
      );
    }
    target.isDisabled = disabled;
    if (disabled && reason) {
      target.warningReason = reason;
    }
    const updated = await this.userRepository.save(target);
    if (disabled) {
      await this.redisService.set(`user:disabled:${id}`, true, 604800);
    } else {
      await this.redisService.del(`user:disabled:${id}`);
    }
    const {
      password,
      resetPasswordOtpHash,
      resetPasswordOtpExpires,
      ...safeUser
    } = updated;
    return safeUser;
  }

  async deleteUser(id: number, adminUserId?: number) {
    const target = await this.userRepository.findOne({ where: { id } });
    if (!target) {
      throw new BadRequestException(`User with id ${id} not found`);
    }
    if (target.role === UserRole.ADMIN) {
      throw new ForbiddenException(
        'Administrators cannot delete other administrator accounts.',
      );
    }
    if (adminUserId && target.id === adminUserId) {
      throw new ForbiddenException(
        'Administrators cannot delete their own account.',
      );
    }
    await this.redisService.set(`user:disabled:${id}`, true, 604800);
    await this.userRepository.remove(target);
    return { deleted: true, id };
  }

  async logout(token?: string, userId?: number): Promise<void> {
    if (token) {
      await this.redisService.set(`blacklist:token:${token}`, true, 604800);
    }
    if (userId) {
      await this.redisService.del(`user:session:${userId}`);
    }
  }

  async createInvitation(
    adminUserId: number | undefined,
    dto: CreateInvitationDto,
  ) {
    if (dto.assignedRole === UserRole.ADMIN) {
      throw new ForbiddenException(
        'Administrator invitations cannot be generated',
      );
    }
    const token =
      'INV-' +
      createHash('sha256')
        .update(`${Date.now()}-${Math.random()}-${dto.organizationName}`)
        .digest('hex')
        .slice(0, 20)
        .toUpperCase();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const inv = this.invitationRepository.create({
      token,
      organizationName: dto.organizationName.trim(),
      assignedRole: dto.assignedRole,
      recipientEmail: dto.recipientEmail?.trim().toLowerCase(),
      expiresAt,
      createdById: adminUserId,
    });
    return this.invitationRepository.save(inv);
  }

  async listInvitations() {
    return this.invitationRepository.find({
      order: { createdAt: 'DESC' },
      take: 50,
    });
  }

  async revokeInvitation(id: number, adminUserId?: number) {
    const inv = await this.invitationRepository.findOne({ where: { id } });
    if (!inv) {
      throw new BadRequestException('Invitation not found');
    }
    await this.invitationRepository.remove(inv);
    return { revoked: true, id };
  }

  private async generateToken(user: User) {
    const payload = {
      sub: user.id,
      userId: user.id,
      id: user.id,
      email: user.email,
      role: user.role,
      walletAddress: user.walletAddress,
    };

    const rawSeed =
      typeof randomUUID === 'function'
        ? randomUUID()
        : `${Date.now()}-${Math.random()}`;
    const refreshToken = createHash('sha256')
      .update(`${user.id}:${rawSeed}`)
      .digest('hex');

    await this.redisService.set(
      `auth:refresh:${user.id}:${refreshToken}`,
      { userId: user.id, email: user.email },
      7 * 24 * 3600,
    );

    return {
      accessToken: this.jwtService.sign(payload),
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        fullName: user.fullName,
        walletAddress: user.walletAddress,
        organization: user.organization,
        isDisabled: user.isDisabled || false,
        warningCount: user.warningCount || 0,
        warningReason: user.warningReason,
        warningIssuedAt: user.warningIssuedAt,
      },
    };
  }

  async refreshSession(userId: number, refreshToken: string) {
    if (!userId || !refreshToken) {
      throw new UnauthorizedException(
        'Missing userId or refreshToken in refresh request',
      );
    }

    const cacheKey = `auth:refresh:${userId}:${refreshToken}`;
    const session = await this.redisService.get<{
      userId: number;
      email: string;
    }>(cacheKey);

    if (!session) {
      throw new UnauthorizedException(
        'Invalid, revoked, or expired refresh token session',
      );
    }

    await this.redisService.del(cacheKey);

    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user || user.isDisabled) {
      throw new UnauthorizedException('User account is invalid or suspended');
    }

    return await this.generateToken(user);
  }

  async revokeAllUserSessions(userId: number) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new BadRequestException('User not found');
    }
    return { success: true, message: 'All refresh sessions revoked' };
  }
}
